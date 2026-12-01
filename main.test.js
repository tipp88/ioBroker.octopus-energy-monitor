'use strict';

const { expect } = require('chai');
const axios = require('axios');

// Mock @iobroker/adapter-core so that requiring main.js doesn't boot the real ioBroker system
// @ts-ignore
require.cache[require.resolve('@iobroker/adapter-core')] = {
	exports: {
		Adapter: class MockAdapter {
			constructor() {
				this.log = {
					info: () => {},
					warn: () => {},
					error: () => {},
					debug: () => {},
				};
			}
			on() {}
		},
	},
};

const factory = require('./main.js');
const adapter = factory({});

function historicalAgreement(id, from, to, cents, monthly = 31) {
	return {
		id, validFrom: from, validTo: to, isActive: false,
		standingChargeGrossRateInformation: [{date: '2020-01-01', rateValidToDate: null, grossRate: String(monthly), vatRate: '19'}],
		unitRateInformation: {__typename: 'SimpleProductUnitRateInformation', latestGrossUnitRateCentsPerKwh: '999',
			grossRateInformation: [{date: '2020-01-01', rateValidToDate: null, grossRate: String(cents), vatRate: '19'}]},
	};
}

describe('Independent provider operation', () => {
	function fixture(octopus, inexogy, staleObjectView = false) {
		const a = factory({});
		const states = {};
		const objects = {};
		const calls = [];
		const errors = [];
		a.namespace = 'octopus-energy-monitor.0';
		a.config = {
			octopusEmail: octopus ? 'test' : '',
			octopusPassword: octopus ? 'test' : '',
			inexogyEmail: inexogy ? 'test' : '',
			inexogyPassword: inexogy ? 'test' : '',
			syncDays: 1,
			enableHistorySync: true,
			historyInstance: 'influxdb.0',
		};
		a.hasOctopus = octopus;
		a.hasInexogy = inexogy;
		a.log.error = message => errors.push(message);
		const local = id => id.replace(a.namespace + '.', '');
		a.getStateAsync = async id => states[local(id)] || null;
		a.setStateAsync = async (id, state) => {
			states[local(id)] = state;
		};
		a.setObjectNotExistsAsync = async (id, obj) => {
			objects[a.namespace + '.' + id] = obj;
		};
		a.getAdapterObjectsAsync = async () => (staleObjectView ? {} : { ...objects });
		a.delObjectAsync = async () => {};
		a.subscribeStates = () => {};
		a.setTimeout = () => 1;
		a.sendToAsync = async (target, command, payload) => {
			calls.push({ command, payload });
			return { success: true };
		};
		a.fetchOctopusMasterData = async () => {
			calls.push({ command: 'octopusMaster' });
			a.masterData = { rates: [{ name: 'Standard', rateEuros: 0.3, from: '00:00', to: '24:00' }], isTimeOfUse: false };
			return a.masterData;
		};
		a.fetchOctopusDevices = async () => {};
		a.fetchOctopusMeterReadings = async () => null;
		a.fetchInexogyMasterData = async () => {
			a.inexogyMeterId = 'test-meter';
		};
		a.fetchOctopus = async () => {
			calls.push({ command: 'octopusDay' });
			if (!a.masterData) return null;
			return {
				total: 2,
				totalCost: 0.6,
				slots: { Standard: { consumption: 2, cost: 0.6 } },
				rawIntervals: [{ ts: 1, val: 2 }],
			};
		};
		a.fetchInexogyReadings = async (_, __, start) => {
			calls.push({ command: 'inexogyDay' });
			return [
				{ time: start.getTime(), values: { energy: 10000000000 } },
				{ time: start.getTime() + 900000, values: { energy: 30000000000 } },
			];
		};
		return { a, states, objects, calls, errors };
	}

	it('allows a two-year lookback in Admin and schedules the next run at the five-minute minimum', async () => {
		const settings = require('./admin/jsonConfig.json').items.settingsTab.items;
		expect(settings.syncDays.max).to.be.at.least(731);
		expect(settings.updateInterval.min).to.equal(5);
		for (const minutes of [1, 5, 15]) {
			const { a } = fixture(true, false);
			a.config.updateInterval = minutes;
			const timers = [];
			a.setTimeout = (callback, delay) => timers.push({ callback, delay });
			a.syncData = async () => {};
			await a.onReady();
			await timers[0].callback();
			expect(timers[1].delay).to.equal(Math.max(5, minutes) * 60000);
		}
	});

	it('polls both providers while history starts late and recovers after a lost write acknowledgement', async () => {
		const { a, states, calls } = fixture(true, true);
		const timers = [];
		const registrations = [];
		const stored = new Map();
		let online = false;
		let loseReply = true;
		a.setTimeout = (callback, delay) => timers.push({ callback, delay });
		const fetch = a.fetchOctopus;
		a.fetchOctopus = async (start) => ({
			...await fetch(),
			rawIntervals: [{ ts: +start, val: 0 }, { ts: +start + 900000, val: 2 }],
		});
		a.sendToAsync = async (target, command, payload, options) => {
			expect(target).to.equal('influxdb.0');
			expect(options.timeout).to.be.within(1, 30000);
			if (command === 'enableHistory') {
				registrations.push(payload.id);
				if (!online && payload.id.includes('.octopus.')) throw new Error('Timeout exceeded');
				return { success: online };
			}
			expect(online).to.equal(true);
			if (command === 'getHistory') {
				return { result: [...(stored.get(payload.id) || [])] };
			}
			expect(command).to.equal('storeState');
			for (const { id, state } of payload) {
				if (!stored.has(id)) stored.set(id, []);
				expect(stored.get(id).some(point => point.ts === state.ts)).to.equal(false);
				stored.get(id).push(state);
				if (loseReply) {
					loseReply = false;
					throw new Error('Timeout exceeded');
				}
			}
			return { success: true };
		};

		await a.onReady();
		expect(registrations).to.be.empty;
		expect(timers[0].delay).to.equal(5000);
		await timers[0].callback();
		for (const source of ['octopus', 'inexogy']) {
			expect(calls.filter(call => call.command === source + 'Day')).to.have.length(1);
		}
		const pending = Object.keys(states).filter(id => id.endsWith('.pendingIntervalRepair'));
		expect(pending).to.have.length(2);
		expect(states['info.sync.running'].val).to.equal(false);
		expect(timers).to.have.length(2);

		online = true;
		await timers[1].callback();
		for (const id of pending) {
			if (states[id].val) {
				const job = JSON.parse(states[id].val);
				states[id].val = JSON.stringify({ ...job, retryAt: 0 });
			}
		}
		await timers[2].callback();
		expect(stored.get(a.namespace + '.octopus.info.15MinConsumption').map(p => p.val)).to.deep.equal([0, 2]);
		expect(stored.get(a.namespace + '.inexogy.info.15MinConsumption')).to.have.length(1);
		expect(pending.every(id => states[id].val === null)).to.equal(true);
		expect(registrations).to.have.length(4);
		for (const source of ['octopus', 'inexogy']) {
			expect(calls.filter(call => call.command === source + 'Day')).to.have.length(1);
		}
	});

	it('restores all quarter hours on both Berlin clock-change days at their original timestamps', async () => {
		const { repairIntervals } = require('./lib/interval-repair');
		for (const [date, count] of [['2026-03-29', 92], ['2026-10-25', 100]]) {
			const { start, end } = adapter.getBerlinDay(new Date(date + 'T12:00:00Z'));
			for (const source of ['octopus', 'inexogy']) {
				const offset = source === 'inexogy' ? 1 : 0;
				const points = Array.from({ length: count }, (_, i) => ({ ts: +start + (i + offset) * 900000, val: i }));
				const stored = [];
				const send = async (command, payload) => {
					if (command === 'getHistory') {
						return { result: stored.filter(p => p.ts > payload.options.start && p.ts < payload.options.end) };
					}
					expect(command).to.equal('storeState');
					stored.push(...payload.map(({ state }) => ({ ts: state.ts, val: state.val })));
					return { success: true };
				};
				await repairIntervals(send, source, +start, +end, points, source);
				await repairIntervals(send, source, +start, +end, points, source);
				expect(stored).to.deep.equal(points);
			}
		}
	});

	it('handles unload during the first diagnostic write without logging or scheduling another sync', async () => {
		const { a, errors } = fixture(true, false);
		const timers = [];
		a.setTimeout = callback => timers.push(callback);
		a.clearTimeout = () => {};
		await a.onReady();
		let finishWrite;
		a.setObjectNotExistsAsync = () => new Promise(resolve => { finishWrite = resolve; });
		const run = timers[0]();
		let unloaded = false;
		const unload = a.onUnload(() => { unloaded = true; });
		finishWrite();
		await Promise.all([run, unload]);
		expect(unloaded).to.equal(true);
		expect(a.activeSync).to.equal(null);
		expect(errors).to.deep.equal([]);
		expect(timers).to.have.length(1);
	});

	it('logs a failed sync and retries at the normal interval on initial and recurring runs', async () => {
		const { a, errors } = fixture(true, false);
		const timers = [];
		a.config.updateInterval = 5;
		a.setTimeout = (callback, delay) => timers.push({ callback, delay });
		await a.onReady();
		a.writeDiagnostics = async () => { throw new Error('diagnostic write failed'); };
		await timers[0].callback();
		await timers[1].callback();
		expect(errors).to.deep.equal(Array(2).fill('Scheduled synchronization failed: diagnostic write failed'));
		expect(timers.map(timer => timer.delay)).to.deep.equal([5000, 300000, 300000]);
	});

	for (const [octopus, inexogy] of [
		[true, false],
		[false, true],
		[true, true],
	]) {
		it(`starts and synchronizes with Octopus=${octopus}, Inexogy=${inexogy}`, async () => {
			const { a, states, calls, objects, errors } = fixture(octopus, inexogy);
			await a.onReady();
			expect(a.syncTimeout).to.equal(1);
			await a.syncData();
			expect(errors).to.deep.equal([]);
			const payload = calls.find(call => call.command === 'storeState').payload;
			expect(payload.some(point => point.id.includes('.octopus.'))).to.equal(octopus);
			expect(payload.some(point => point.id.includes('.inexogy.'))).to.equal(inexogy);
			expect(Object.keys(states).some(id => id.includes('.comparison.'))).to.equal(octopus && inexogy);
			if (!octopus) {
				expect(calls.some(call => call.command.startsWith('octopus'))).to.equal(false);
				expect(Object.keys(objects).some(id => id.includes('.octopus.'))).to.equal(false);
				expect(states['inexogy.currentMonth.totalConsumption'].val).to.be.a('number');
				expect(JSON.parse(states['inexogy.historyJson'].val)[0].total).to.equal(2);
			}
			const exportsBefore = calls.filter(call => call.command === 'storeState').length;
			await a.syncData();
			expect(calls.filter(call => call.command === 'storeState')).to.have.length(exportsBefore);
		});
	}

	it('exports a cached Octopus day when daily-only export is activated without another usage request', async () => {
		const { a, states, calls } = fixture(true, false);
		a.config.enableHistorySync = false;
		await a.syncData();
		a.config.enableDailyHistorySync = true;
		a.getForeignStatesAsync = async ids => Object.fromEntries(Object.entries(states)
			.map(([id, state]) => [a.namespace + '.' + id, state])
			.filter(([id]) => ids.includes(id)));
		await a.syncData();
		await a.syncData();
		expect(calls.filter(c => c.command === 'octopusDay')).to.have.length(1);
		const batches = calls.filter(c => c.command === 'storeState');
		expect(batches).to.have.length(1);
		expect(batches[0].payload.map(p => p.id.replace(a.namespace + '.octopus.daily.', '')).sort())
			.to.deep.equal(['consumption', 'cost', 'tariff.standard.consumption', 'tariff.standard.cost']);
	});

	it('fetches Module 1 diagnostics without manual settings and keeps ordinary daily usage', async () => {
		const { a, states, errors } = fixture(true, true);
		Object.assign(a.config, { octopusAccount: 'test', enwgEnabled: true, enwgAutoGridFees: true,
			enwgStartDate: '2020-01-01', retentionDays: 2, enwgTimeWindows: [] });
		const master = a.fetchOctopusMasterData;
		a.fetchOctopusMasterData = async () => {
			await master();
			a.masterData.gridOperatorCode = 'test';
			return a.masterData;
		};
		const response = { module: 'MODULE_1', gridFees: [{ rate: 'unused' }] };
		const warnings = [];
		a.log.warn = message => warnings.push(message);
		a.requestOctopus = async () => ({ status: 200, data: { data: { variableGridFees: response } } });
		await a.onReady();
		await a.syncData();
		expect(errors).to.deep.equal([]);
		expect(JSON.parse(states['info.api.gridFees.rawResponse'].val)).to.deep.equal(response);
		expect(states['info.api.gridFees.rejectionReason'].val).to.equal('module_not_3');
		expect(warnings.filter(message => message.includes('Configure manual grid fees'))).to.have.length(1);
		for (const source of ['octopus', 'inexogy']) {
			const daily = Object.keys(states).filter(id => id.endsWith(`.${source}.gridFeeSource`));
			expect(daily).to.have.length(2);
			for (const id of daily) {
				expect(states[id].val).to.equal('unavailable');
				const base = id.slice(0, -'gridFeeSource'.length);
				expect(states[base + 'gridFeeSchedule'].val).to.equal('null');
				expect(states[base + 'dailyConsumption'].val).to.equal(2);
				expect(states[base + 'ntConsumption'].val).to.equal(null);
			}
		}
	});

	it('corrects cached multi-window days once, resumes failures and does not export intervals again', async () => {
		const { a, states, calls } = fixture(true, true);
		await a.syncData();
		const master = a.fetchOctopusMasterData;
		a.fetchOctopusMasterData = async () => {
			await master();
			a.masterData.rates[0].windows = [{ from: '00:00', to: '12:00' }, { from: '12:00', to: '24:00' }];
		};
		const fetchDay = a.fetchOctopus;
		let attempts = 0;
		a.fetchOctopus = async (...args) => {
			attempts++;
			if (attempts === 1) {
				a.octopusRateLimited = true;
				return null;
			}
			return fetchDay(...args);
		};
		const exportsBefore = calls.filter(call => call.command === 'storeState').length;
		await a.syncData();
		expect(Object.keys(states).some(id => id.endsWith('.octopus.tariffWindowVersion'))).to.equal(false);
		expect(Object.keys(states).some(id => id.endsWith('.inexogy.tariffWindowVersion'))).to.equal(true);
		await a.syncData();
		expect(Object.keys(states).some(id => id.endsWith('.octopus.tariffWindowVersion'))).to.equal(true);
		await a.syncData();
		expect(attempts).to.equal(2);
		expect(calls.filter(call => call.command === 'inexogyDay')).to.have.length(2);
		expect(calls.filter(call => call.command === 'storeState')).to.have.length(exportsBefore);
	});

	it('resumes EnWG changes from per-source markers after failure without repeat exports', async () => {
		const { a, states, calls, errors } = fixture(true, true);
		await a.syncData();
		const exportsBefore = calls.filter(call => call.command === 'storeState').length;
		a.enwgConfigHash = 'new-settings';
		a.isEnwgActiveForDate = () => true;
		const fetchDay = a.fetchOctopus;
		let attempts = 0;
		a.fetchOctopus = async (...args) => {
			attempts++;
			if (attempts === 1) { a.octopusRateLimited = true; return null; }
			return fetchDay(...args);
		};
		await a.syncData();
		expect(Object.keys(states).some(id => id.endsWith('.octopus.enwgConfigHash'))).to.equal(false);
		expect(Object.values(states).some(state => state.val === 'new-settings')).to.equal(true);
		// The global change flag has been cleared; the daily marker must still cause a retry.
		expect(a.enwgConfigChanged).to.equal(false);
		await a.syncData();
		await a.syncData();
		expect(attempts).to.equal(2);
		expect(calls.filter(call => call.command === 'inexogyDay')).to.have.length(2);
		expect(calls.filter(call => call.command === 'storeState')).to.have.length(exportsBefore);
		expect(Object.entries(states).find(([id]) => id.endsWith('.octopus.enwgConfigHash'))[1].val).to.equal('new-settings');
		expect(errors).to.deep.equal([]);
	});

	it('reprices positive legacy days only on opt-in with known prices and resumes after failure', async () => {
		const {a, states, calls} = fixture(true, false);
		await a.syncData();
		const initialExports = calls.filter(call => call.command === 'storeState').length;
		const master = a.fetchOctopusMasterData;
		let agreements = [];
		a.fetchOctopusMasterData = async () => { await master(); a.masterData.agreements = agreements; };
		let attempts = 0;
		a.fetchOctopus = async (start, end) => {
			attempts++;
			if (attempts === 1) { a.octopusRateLimited = true; return null; }
			return a.calculateHistoricalUsage([{node:{startAt:start.toISOString(), value:'2'}}],start,end);
		};
		a.config.recalculateHistoricalPrices = true;
		await a.syncData();
		expect(attempts).to.equal(0); // No prices: no unnecessary consumption requests.
		agreements = [historicalAgreement('historical', '2020-01-01T00:00:00Z', null, 20)];
		a.config.recalculateHistoricalPrices = false;
		await a.syncData();
		expect(attempts).to.equal(0);
		a.config.recalculateHistoricalPrices = true;
		await a.syncData();
		expect(Object.keys(states).some(id => id.endsWith('.pricingVersion'))).to.equal(false);
		await a.syncData();
		expect(Object.entries(states).find(([id]) => id.endsWith('.octopus.pricingVersion'))[1].val).to.equal(1);
		await a.syncData();
		expect(attempts).to.equal(2);
		expect(calls.filter(call => call.command === 'storeState')).to.have.length(initialExports);
	});

	it('keeps missing historical costs null in states, aggregates, JSON and subsequent cached syncs', async () => {
		const { mock } = require('node:test');
		// Yesterday must belong to the current month for the monthly cost assertion.
		mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
		try {
			const {a, states} = fixture(true, true);
			const master = a.fetchOctopusMasterData;
			a.fetchOctopusMasterData = async () => { await master(); a.masterData.agreements = []; };
			a.fetchOctopus = async (start,end) => a.calculateHistoricalUsage([{node:{startAt:start.toISOString(),value:'2'}}],start,end);
			await a.syncData();
			const dailyCost = Object.keys(states).find(id => id.endsWith('.octopus.totalCost'));
			expect(states[dailyCost].val).to.equal(null);
			expect(states[dailyCost + 'Available'].val).to.equal(false);
			expect(states['octopus.currentMonth.totalCost'].val).to.equal(null);
			const json = JSON.parse(states['octopus.historyJson'].val)[0];
			expect(json.total).to.equal(2);
			expect(json.totalCost).to.equal(null);
			expect(json.costStatus).to.equal('missing_historical_price');
			// Force only Inexogy to be refreshed, so cached Octopus costs are rewritten.
			states[Object.keys(states).find(id=>id.endsWith('.inexogy.dailyConsumption'))].val = 0;
			await a.syncData();
			expect(states[dailyCost].val).to.equal(null);
		} finally {
			mock.timers.reset();
		}
	});

	it('continues Inexogy when Octopus master data is unavailable', async () => {
		const { a, states, calls, errors } = fixture(true, true);
		a.fetchOctopusMasterData = async () => null;
		await a.syncData();
		expect(errors).to.deep.equal([]);
		expect(Object.keys(states).some(id => id.endsWith('.inexogy.dailyConsumption'))).to.equal(true);
		expect(Object.entries(states).find(([id]) => id.endsWith('.comparison.available'))[1].val).to.equal(false);
		expect(
			calls.find(call => call.command === 'storeState').payload.every(point => point.id.includes('.inexogy.')),
		).to.equal(true);
	});

	it('keeps refetching zero days without comparing them and clears stale differences', async () => {
		const { a, states, objects, errors } = fixture(true, true);
		const warnings = [];
		a.log.warn = message => warnings.push(message);
		let requests = 0;
		const fetch = a.fetchOctopus;
		a.fetchOctopus = async () => {
			requests++;
			return { ...await fetch(), total: 0 };
		};
		const day = new Date();
		day.setDate(day.getDate() - 1);
		const base = `history.${day.getFullYear()}.${String(day.getMonth() + 1).padStart(2, '0')}.${String(day.getDate()).padStart(2, '0')}.comparison`;
		states[`${base}.hasDiscrepancy`] = { val: true };
		states[`${base}.standardDifference`] = { val: 5 };
		objects[`${a.namespace}.${base}.standardDifference`] = { type: 'state' };
		await a.syncData();
		await a.syncData();
		expect(errors).to.deep.equal([]);
		expect(requests).to.equal(2);
		expect(warnings).to.deep.equal([]);
		expect(states[`${base}.available`].val).to.equal(false);
		expect(states[`${base}.difference`].val).to.equal(null);
		expect(states[`${base}.hasDiscrepancy`].val).to.equal(null);
		expect(states[`${base}.standardDifference`].val).to.equal(null);
	});

	it('also refetches zero Inexogy days and excludes them from comparisons', async () => {
		const { a, states, errors } = fixture(true, true);
		const warnings = [];
		a.log.warn = message => warnings.push(message);
		let requests = 0;
		a.fetchInexogy = async () => {
			requests++;
			return { total: 0, slots: {}, rawIntervals: [] };
		};
		await a.syncData();
		await a.syncData();
		expect(requests).to.equal(2);
		expect(warnings).to.deep.equal([]);
		expect(errors).to.deep.equal([]);
		expect(Object.entries(states).find(([id]) => id.endsWith('.comparison.available'))[1].val).to.equal(false);
	});

	it('warns only on a persisted transition to a discrepancy, including after restart', async () => {
		const first = fixture(true, true);
		const warnings = [];
		first.a.log.warn = message => warnings.push(message);
		const fetch = first.a.fetchOctopus;
		first.a.fetchOctopus = async () => ({ ...await fetch(), total: 3 });
		await first.a.syncData();
		expect(warnings).to.have.length(1);
		const restarted = fixture(true, true);
		Object.assign(restarted.states, first.states);
		Object.assign(restarted.objects, first.objects);
		restarted.a.log.warn = message => warnings.push(message);
		restarted.a.enwgConfigChanged = true;
		restarted.a.isEnwgActiveForDate = () => true;
		const fetchAgain = restarted.a.fetchOctopus;
		let total = 3;
		restarted.a.fetchOctopus = async () => ({ ...await fetchAgain(), total });
		await restarted.a.syncData();
		expect(warnings).to.have.length(1);
		total = 2;
		restarted.a.enwgConfigChanged = true;
		await restarted.a.syncData();
		total = 3;
		restarted.a.enwgConfigChanged = true;
		await restarted.a.syncData();
		expect(warnings).to.have.length(2);
		expect([...first.errors, ...restarted.errors]).to.deep.equal([]);
	});

	it('rechecks a flagged cached day from Octopus only and preserves it on unusable replies', async () => {
		const { a, calls, states, errors } = fixture(true, true);
		const warnings = [];
		a.log.warn = message => warnings.push(message);
		let total = 3;
		const fetch = a.fetchOctopus;
		a.fetchOctopus = async () => ({ ...await fetch(), total });
		await a.syncData();
		const retry = Object.keys(states).find(id => id.endsWith('.comparison.nextOctopusRetry'));
		const day = retry.split('.comparison.')[0];
		const attempts = () => calls.filter(call => call.command === 'octopusDay').length;
		await a.syncData();
		expect(attempts()).to.equal(1);
		delete states[retry]; // Existing installations have no retry timestamp.
		total = 0;
		await a.syncData();
		expect(attempts()).to.equal(2);
		expect(states[day + '.octopus.dailyConsumption'].val).to.equal(3);
		expect(states[day + '.comparison.hasDiscrepancy'].val).to.equal(true);
		expect(states[retry].val).to.be.greaterThan(Date.now() + 23 * 3600000);
		total = 2.06;
		await a.syncData();
		expect(attempts()).to.equal(2);
		states[retry].val = Date.now() - 1;
		await a.syncData();
		await a.syncData();
		expect(attempts()).to.equal(3);
		expect(states[day + '.octopus.dailyConsumption'].val).to.equal(2.06);
		expect(states[day + '.comparison.difference'].val).to.equal(0.06);
		expect(states[day + '.comparison.hasDiscrepancy'].val).to.equal(false);
		expect(states[retry].val).to.equal(0);
		expect(calls.filter(c => c.command === 'inexogyDay')).to.have.length(1);
		expect(warnings).to.have.length(1);
		expect(errors).to.deep.equal([]);
	});

	it('recovers a failed interval repair after the discrepancy clears without refetching the day', async () => {
		const { a, states, calls } = fixture(true, true);
		const fetch = a.fetchOctopus;
		const send = a.sendToAsync;
		const repairs = [];
		let online = false;
		let startMs;
		a.fetchOctopus = async (start, end, retry) => {
			startMs = start.getTime();
			return { ...await fetch(), total: retry ? 2 : 3, repairPoints: retry ? [
				{ts:startMs, val:0.5}, {ts:startMs+900000,val:1}, {ts:startMs+1800000,val:0.5},
			] : [] };
		};
		a.sendToAsync = async (target, cmd, payload) => {
			if (cmd === 'getHistory') {
				if (!online) throw new Error('offline');
				return {result:[{ts:startMs,val:0.25}, {ts:startMs+900000,val:1}, {ts:startMs+2700000,val:2}]};
			}
			if (cmd === 'features') return {supportedFeatures:['update']};
			if (online) repairs.push({cmd,payload});
			return send(target, cmd, payload);
		};
		await a.syncData();
		const retry = Object.keys(states).find(id => id.endsWith('.comparison.nextOctopusRetry'));
		states[retry].val = 0;
		await a.syncData();
		const pending = Object.keys(states).find(id => id.endsWith('.pendingIntervalRepair'));
		expect(states[retry.replace('nextOctopusRetry','hasDiscrepancy')].val).to.equal(false);
		const job = JSON.parse(states[pending].val);
		states[pending].val = JSON.stringify({...job,retryAt:0});
		online = true;
		await a.syncData();
		expect(calls.filter(c => c.command === 'octopusDay')).to.have.length(2);
		expect(repairs.map(r => r.cmd)).to.deep.equal(['storeState','update']);
		expect(repairs[0].payload.map(p => p.state.ts)).to.deep.equal([startMs+1800000]);
		expect(repairs[1].payload.state).to.include({ts:startMs,val:0.5});
		expect(states[pending].val).to.equal(null);
	});

	it('continues Octopus when Inexogy returns no readings', async () => {
		const { a, calls, states, errors } = fixture(true, true);
		a.fetchInexogyReadings = async () => [];
		await a.syncData();
		expect(errors).to.deep.equal([]);
		await a.syncData();
		expect(calls.filter(call => call.command === 'storeState')).to.have.length(1);
	});

	it('does not schedule synchronization without any complete credentials', async () => {
		const { a } = fixture(false, false);
		await a.onReady();
		expect(a.syncTimeout).to.equal(undefined);
	});

	it('aggregates the current Octopus period before newly created objects appear in the object view', async () => {
		const RealDate = global.Date;
		// @ts-ignore
		global.Date = function (...args) {
			if (args.length === 0) {
				return new RealDate(2026, 8, 18);
			}
			// @ts-ignore
			return new RealDate(...args);
		};
		global.Date.now = () => new RealDate(2026, 8, 18).getTime();
		global.Date.UTC = RealDate.UTC;
		global.Date.parse = RealDate.parse;

		try {
			const { a, states, errors } = fixture(true, false, true);
			a.config.billingPeriodStartDay = 17;
			await a.syncData();

			expect(errors).to.deep.equal([]);
			expect(states['octopus.periods.2026-09-17.totalConsumption'].val).to.equal(2);
			expect(states['octopus.periods.current.totalConsumption'].val).to.equal(2);
			expect(states['octopus.periods.current.startDate'].val).to.equal('2026-09-17');
		} finally {
			global.Date = RealDate;
		}
	});

	for (const [year, month, day, previousKey, previousDays] of [
		[2026, 10, 18, '2026-10-18', 31],
		[2026, 11, 1, '2026-11-01', 30],
	]) {
		it(`rolls the current period over on ${year}-${month + 1}-${day} before its first reading`, async () => {
			const RealDate = global.Date;
			let now = new RealDate(year, month, day, 12);
			// @ts-ignore
			global.Date = function (...args) {
				// @ts-ignore
				return args.length ? new RealDate(...args) : new RealDate(now);
			};
			global.Date.now = () => now.getTime();
			global.Date.UTC = RealDate.UTC;
			global.Date.parse = RealDate.parse;
			try {
				const { a, states, errors } = fixture(true, false);
				a.config.billingPeriodStartDay = day;
				a.config.syncDays = previousDays;
				a.config.retentionDays = previousDays;
				a.enwgEnabled = true;
				a.config.enwgEnabled = true;
				a.config.enwgStartDate = '2026-01-01';
				states['octopus.periods.current.startDate'] = { val: previousKey, ack: true };
				states['octopus.periods.current.totalConsumption'] = { val: 534.251, ack: true };
				states['octopus.periods.current.standardConsumption'] = { val: 500, ack: true };
				states['octopus.periods.current.ntConsumption'] = { val: 400, ack: true };
				await a.syncData();
				expect(errors).to.deep.equal([]);
				const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
				const end = a.getPeriodDates(now, day).end;
				const endKey = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
				for (const base of [`octopus.periods.${key}`, 'octopus.periods.current']) {
					expect(states[`${base}.startDate`].val).to.equal(key);
					expect(states[`${base}.endDate`].val).to.equal(endKey);
					for (const name of ['totalConsumption', 'totalCost', 'totalCostWithStandingCharge',
						'standardConsumption', 'standardCost', 'unpricedConsumption',
						'ntConsumption', 'ntCost', 'ntCostNet', 'stConsumption', 'htConsumption']) {
						expect(states[`${base}.${name}`]?.val, `${base}.${name}`).to.equal(0);
					}
				}
				const previousTotal = states[`octopus.periods.${previousKey}.totalConsumption`].val;
				expect(previousTotal).to.equal(previousDays * 2);
				expect(states[`octopus.periods.${previousKey}.totalCost`].val).to.be.closeTo(previousDays * 0.6, 0.001);

				// Historical standing charges must also be zero for a period with no elapsed days.
				a.masterData.agreements = [historicalAgreement('test', '2026-01-01', null, 30)];
				await a.aggregateHistory();
				expect(states['octopus.periods.current.totalCostWithStandingCharge'].val).to.equal(0);

				// The next day's sync adds the first reading without changing the closed period.
				now = new RealDate(year, month, day + 1, 12);
				a.config.syncDays = 1;
				await a.syncData();
				expect(errors).to.deep.equal([]);
				expect(states['octopus.periods.current.totalConsumption'].val).to.equal(2);
				expect(states[`octopus.periods.${key}.totalConsumption`].val).to.equal(2);
				expect(states[`octopus.periods.${previousKey}.totalConsumption`].val).to.equal(previousTotal);
			} finally {
				global.Date = RealDate;
			}
		});
	}

	it('aggregates cached Octopus days when the object view is incomplete after an instance start', async () => {
		const RealDate = global.Date;
		// @ts-ignore
		global.Date = function (...args) {
			if (args.length === 0) {
				return new RealDate(2026, 8, 18);
			}
			// @ts-ignore
			return new RealDate(...args);
		};
		global.Date.now = () => new RealDate(2026, 8, 18).getTime();
		global.Date.UTC = RealDate.UTC;
		global.Date.parse = RealDate.parse;

		try {
			const { a, states, calls, errors } = fixture(true, false, true);
			a.config.billingPeriodStartDay = 17;
			states['history.2026.09.17.octopus.dailyConsumption'] = { val: 2, ack: true };
			states['history.2026.09.17.octopus.totalCost'] = { val: 0.6, ack: true };
			states['history.2026.09.17.octopus.standardConsumption'] = { val: 2, ack: true };
			states['history.2026.09.17.octopus.standardCost'] = { val: 0.6, ack: true };

			await a.syncData();

			expect(errors).to.deep.equal([]);
			expect(calls.some(call => call.command === 'octopusDay')).to.equal(false);
			expect(states['octopus.periods.2026-09-17.totalConsumption'].val).to.equal(2);
			expect(states['octopus.periods.current.totalConsumption'].val).to.equal(2);
		} finally {
			global.Date = RealDate;
		}
	});

	it('prioritizes the current Octopus period when the API limits the initial request burst', async () => {
		const RealDate = global.Date;
		// @ts-ignore
		global.Date = function (...args) {
			if (args.length === 0) {
				return new RealDate(2026, 8, 23);
			}
			// @ts-ignore
			return new RealDate(...args);
		};
		global.Date.now = () => new RealDate(2026, 8, 23).getTime();
		global.Date.UTC = RealDate.UTC;
		global.Date.parse = RealDate.parse;

		try {
			const { a, states, errors } = fixture(true, false, true);
			a.config.billingPeriodStartDay = 17;
			a.config.syncDays = 30;
			let octopusRequests = 0;
			const requestedDates = [];
			a.fetchOctopus = async start => {
				octopusRequests++;
				requestedDates.push(
					`${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`,
				);
				if (octopusRequests > 15) {
					return null;
				}
				return {
					total: 2,
					totalCost: 0.6,
					slots: { Standard: { consumption: 2, cost: 0.6 } },
					rawIntervals: [],
				};
			};

			await a.syncData();

			expect(errors).to.deep.equal([]);
			expect(requestedDates[0]).to.equal('2026-09-22');
			expect(states['octopus.periods.2026-09-17.totalConsumption'].val).to.equal(12);
			expect(states['octopus.periods.current.totalConsumption'].val).to.equal(12);
		} finally {
			global.Date = RealDate;
		}
	});

	it('aggregates EnWG NT, ST and HT values into dated and current billing periods', async () => {
		const RealDate = global.Date;
		// @ts-ignore
		global.Date = function (...args) {
			if (args.length === 0) {
				return new RealDate(2026, 8, 23);
			}
			// @ts-ignore
			return new RealDate(...args);
		};
		global.Date.now = () => new RealDate(2026, 8, 23).getTime();
		global.Date.UTC = RealDate.UTC;
		global.Date.parse = RealDate.parse;

		try {
			const { a, states, errors } = fixture(true, false, true);
			a.config.billingPeriodStartDay = 17;
			a.config.syncDays = 6;
			a.config.enwgStartDate = '2026-09-01';
			a.enwgEnabled = true;
			a.fetchOctopus = async () => ({
				total: 2,
				totalCost: 0.6,
				slots: { Standard: { consumption: 2, cost: 0.6 } },
				enwgSlots: {
					NT: { consumption: 0.5, costGross: 0.1, costNet: 0.08 },
					ST: { consumption: 1, costGross: 0.3, costNet: 0.25 },
					HT: { consumption: 0.5, costGross: 0.2, costNet: 0.17 },
				},
				rawIntervals: [],
			});

			await a.syncData();

			expect(errors).to.deep.equal([]);
			for (const periodPath of ['octopus.periods.2026-09-17', 'octopus.periods.current']) {
				expect(states[`${periodPath}.ntConsumption`].val).to.equal(3);
				expect(states[`${periodPath}.ntCost`].val).to.equal(0.6);
				expect(states[`${periodPath}.ntCostNet`].val).to.equal(0.48);
				expect(states[`${periodPath}.stConsumption`].val).to.equal(6);
				expect(states[`${periodPath}.stCost`].val).to.equal(1.8);
				expect(states[`${periodPath}.stCostNet`].val).to.equal(1.5);
				expect(states[`${periodPath}.htConsumption`].val).to.equal(3);
				expect(states[`${periodPath}.htCost`].val).to.equal(1.2);
				expect(states[`${periodPath}.htCostNet`].val).to.equal(1.02);
			}
		} finally {
			global.Date = RealDate;
		}
	});

	it('logs Octopus GraphQL errors with their code, description and requested date', async () => {
		const a = factory({});
		const errors = [];
		a.config = {
			octopusAccount: 'A-TEST',
			enableHistorySync: false,
		};
		a.masterData = {
			propertyId: 'property-test',
			isTimeOfUse: false,
			rates: [{ name: 'Standard', rateEuros: 0.3 }],
		};
		a.octopusAuthToken = 'test-token';
		a.log.error = message => errors.push(message);
		const originalPost = axios.post;
		axios.post = async () => ({
			status: 200,
			headers: { 'retry-after': '30', 'x-ratelimit-remaining': '0' },
			data: {
				errors: [
					{
						message: 'Request was rate limited.',
						extensions: {
							errorCode: 'KT-CT-1199',
							errorDescription: 'Too many requests.',
						},
					},
				],
			},
		});

		try {
			const result = await a.fetchOctopus(new Date(2026, 8, 22), new Date(2026, 8, 23));
			expect(result).to.equal(null);
			expect(a.octopusRateLimited).to.equal(true);
			expect(errors).to.deep.equal([
				'Octopus usage API GraphQL error for 2026-09-22: KT-CT-1199: Too many requests. Further Octopus requests are skipped until the next synchronization (retry-after=30, rate-remaining=0).',
			]);
		} finally {
			axios.post = originalPost;
		}
	});

	it('stops further Octopus requests after a rate limit while continuing the sync', async () => {
		const { a, calls, errors } = fixture(true, true, true);
		a.config.syncDays = 5;
		let octopusRequests = 0;
		a.fetchOctopus = async () => {
			octopusRequests++;
			a.octopusRateLimited = true;
			return null;
		};

		await a.syncData();

		expect(errors).to.deep.equal([]);
		expect(octopusRequests).to.equal(1);
		expect(calls.filter(call => call.command === 'inexogyDay')).to.have.length(5);
	});
});

describe('Historical agreement pricing', () => {
	const {agreementAt, grossPrice} = require('./lib/historical-prices');
	function setup(agreements) {
		const a=factory({}); a.config={}; a.masterData={agreements, rates:[]}; return a;
	}
	it('selects expired agreements and rejects gaps, revocations and ambiguous overlaps', () => {
		const old=historicalAgreement('old','2026-01-01T00:00:00Z','2026-06-01T00:00:00Z',20);
		const next=historicalAgreement('new','2026-06-01T00:00:00Z',null,30);
		expect(agreementAt([old,next],new Date('2026-05-31T23:59:59Z'))).to.equal(old);
		expect(agreementAt([old,next],new Date('2026-06-01T00:00:00Z'))).to.equal(next);
		expect(agreementAt([old],new Date('2026-06-01T00:00:00Z'))).to.equal(null);
		expect(agreementAt([next,{...next}],new Date('2026-07-01T00:00:00Z'))).to.equal(null);
		expect(agreementAt([{...next,isRevoked:true}],new Date('2026-07-01T00:00:00Z'))).to.equal(null);
	});
	it('uses gross-price validity with exclusive end dates and preserves zero/negative prices', () => {
		const prices=[{date:'2026-01-01',rateValidToDate:'2026-02-01',grossRate:'0',vatRate:'19'},
			{date:'2026-02-01',rateValidToDate:null,grossRate:'-5',vatRate:'19'}];
		expect(grossPrice(prices,'2026-01-31',100).euros).to.equal(0);
		expect(grossPrice(prices,'2026-02-01',100).euros).to.equal(-0.05);
		expect(grossPrice(prices,'2025-12-31',100)).to.equal(null);
		expect(grossPrice({date:'2026-01-01',grossRate:null},'2026-01-02',100)).to.equal(null);
	});
	it('prices an intraday agreement switch per interval, not using the latest active price', () => {
		const a=setup([historicalAgreement('old','2026-01-01T00:00:00Z','2026-09-17T10:00:00Z',20),
			historicalAgreement('new','2026-09-17T10:00:00Z',null,30)]);
		const day=a.getBerlinDay(new Date('2026-09-17T12:00:00Z'));
		const edges=['2026-09-17T09:45:00Z','2026-09-17T10:00:00Z'].map(startAt=>({node:{startAt,value:'1'}}));
		const result=a.calculateHistoricalUsage(edges,day.start,day.end);
		expect(result.total).to.equal(2);
		expect(result.totalCost).to.be.closeTo(0.5,1e-10);
		expect(result.slots.STANDARD.cost).to.be.closeTo(0.5,1e-10);
		expect(result.costAvailable).to.equal(true);
	});
	it('preserves consumption without substituting latest prices or forecasts', () => {
		const agreement=historicalAgreement('missing','2020-01-01T00:00:00Z',null,20);
		agreement.unitRateInformation.grossRateInformation=[];
		agreement.unitRateForecast=[{validFrom:'2026-01-01T00:00:00Z',latestGrossUnitRateCentsPerKwh:'20'}];
		const a=setup([agreement]); const day=a.getBerlinDay(new Date('2026-09-17T12:00:00Z'));
		const result=a.calculateHistoricalUsage([{node:{startAt:day.start.toISOString(),value:'2'}}],day.start,day.end);
		expect(result.total).to.equal(2);
		expect(result.totalCost).to.satisfy(Number.isNaN);
		expect(result.costAvailable).to.equal(false);
		expect(a.hasHistoricalDayPrices(day.start,day.end)).to.equal(false);
	});
	it('prorates historical monthly charges across calendar months and agreement changes', () => {
		const a=setup([historicalAgreement('old','2020-01-01T00:00:00Z','2026-02-01T23:00:00Z',20,31),
			historicalAgreement('new','2026-02-01T23:00:00Z',null,30,56)]);
		const start=a.getBerlinDay(new Date('2026-01-31T12:00:00Z')).start;
		const end=a.getBerlinDay(new Date('2026-02-02T12:00:00Z')).end;
		expect(a.getHistoricalStandingCharge(start,end)).to.be.closeTo(1+31/28+2,1e-10);
	});
	it('keeps one daily share of a monthly charge on a 23 or 25 hour day', () => {
		const a=setup([historicalAgreement('all','2020-01-01T00:00:00Z',null,20,31)]);
		for(const date of ['2026-03-29','2026-10-25']) {
			const day=a.getBerlinDay(new Date(date+'T12:00:00Z'));
			expect(a.getHistoricalStandingCharge(day.start,day.end)).to.be.closeTo(1,1e-10);
		}
	});
	it('uses historical VAT for EnWG net costs', () => {
		const agreement=historicalAgreement('old','2020-01-01T00:00:00Z',null,116);
		agreement.unitRateInformation.grossRateInformation[0].vatRate='16';
		const a=setup([agreement]); a.enwgEnabled=true;
		a.config={enwgStartDate:'2020-01-01',enwgTimeWindows:[]};
		const day=a.getBerlinDay(new Date('2026-09-17T12:00:00Z'));
		const result=a.calculateHistoricalUsage([{node:{startAt:day.start.toISOString(),value:'1'}}],day.start,day.end);
		expect(result.enwgSlots.ST.costNet).to.be.closeTo(1,1e-10);
	});
	it('rejects dynamic forecasts even if a dated base price is supplied', () => {
		const agreement=historicalAgreement('dynamic','2020-01-01T00:00:00Z',null,20);
		agreement.product={code:'OCTOPUS-DYNAMIC'};
		const a=setup([agreement]); const day=a.getBerlinDay(new Date('2026-09-17T12:00:00Z'));
		const result=a.calculateHistoricalUsage([{node:{startAt:day.start.toISOString(),value:'1'}}],day.start,day.end);
		expect(result.costAvailable).to.equal(false);
		expect(result.total).to.equal(1);
	});
	it('aggregates old tariff names and historical charges across a billing-period contract change', async () => {
		const old=historicalAgreement('old','2019-01-01T00:00:00Z','2020-01-31T23:00:00Z',20,31);
		const next=historicalAgreement('next','2020-01-31T23:00:00Z',null,30,58);
		for(const [agreement,name] of [[old,'OLD'],[next,'NEW']]) {
			agreement.unitRateInformation={__typename:'TimeOfUseProductUnitRateInformation',rates:[{
				timeslotName:name,grossRateInformation:agreement.unitRateInformation.grossRateInformation,
				timeslotActivationRules:[{activeFromTime:'00:00',activeToTime:'24:00'}],
			}]};
		}
		const a=setup([old,next]); a.config.billingPeriodStartDay=17; a.namespace='octopus-energy-monitor.0';
		a.masterData.rates=[{name:'NEW'}]; a.masterData.monthlyStandingCharge=999;
		const states={}; const objects={};
		a.getStateAsync=async id=>states[id.replace(a.namespace+'.','')] || null;
		a.setStateAsync=async (id,state)=>{states[id]=state;};
		a.setObjectNotExistsAsync=async()=>{}; a.delObjectAsync=async()=>{};
		for(let i=0;i<31;i++) {
			const date=new Date(Date.UTC(2020,0,17+i,12)).toISOString().slice(0,10).replaceAll('-','.');
			const base=`history.${date}.octopus`;
			states[base+'.dailyConsumption']={val:1}; states[base+'.totalCost']={val:i<15?0.2:0.3};
			states[base+(i<15?'.oldConsumption':'.newConsumption')]={val:1};
			states[base+(i<15?'.oldCost':'.newCost')]={val:i<15?0.2:0.3};
			objects[a.namespace+'.'+base+'.dailyConsumption']={type:'state'};
		}
		await a.aggregateHistory(objects);
		const period='octopus.periods.2020-01-17';
		expect(states[period+'.oldConsumption'].val).to.equal(15);
		expect(states[period+'.newConsumption'].val).to.equal(16);
		expect(states[period+'.totalCost'].val).to.equal(7.8);
		expect(states[period+'.totalCostWithStandingCharge'].val).to.equal(54.8);
		states['history.2020.01.17.octopus.totalCost']={val:null};
		await a.aggregateHistory(objects);
		expect(states[period+'.totalConsumption'].val).to.equal(31);
		expect(states[period+'.totalCost'].val).to.equal(null);
		expect(states[period+'.totalCostAvailable'].val).to.equal(false);
		expect(states[period+'.totalCostWithStandingCharge'].val).to.equal(null);
	});
});

describe('German market days across daylight saving and host timezones', () => {
	const cases = [
		{ date: '2026-02-15', start: '2026-02-14T23:00:00Z', end: '2026-02-15T23:00:00Z', count: 96, go: 20 },
		{ date: '2026-03-29', start: '2026-03-28T23:00:00Z', end: '2026-03-29T22:00:00Z', count: 92, go: 16 },
		{ date: '2026-10-25', start: '2026-10-24T22:00:00Z', end: '2026-10-25T23:00:00Z', count: 100, go: 24 },
	];
	for (const timezone of ['Europe/Berlin', 'UTC', 'America/Los_Angeles']) {
		for (const day of cases) {
			it(`keeps ${day.count} quarters and correct tariffs on ${day.date} with host ${timezone}`, async () => {
				const originalTimezone = process.env.TZ;
				const originalPost = axios.post;
				process.env.TZ = timezone;
				try {
					const a = factory({});
					a.config = {
						enwgStartDate: day.date,
						enwgTimeWindows: [{ months: '*', startTime: '00:00', endTime: '05:00', tariff: 'NT' }],
					};
					a.enwgEnabled = true;
					a.masterData = { isTimeOfUse: true, rates: [
						{ name: 'GO', rateEuros: 0.2, from: '00:00', to: '05:00' },
						{ name: 'STANDARD', rateEuros: 0.3, from: '05:00', to: '00:00' },
					] };
					const { start, end, date } = a.getBerlinDay(new Date(day.date + 'T12:00:00Z'));
					expect(start.getTime()).to.equal(Date.parse(day.start));
					expect(end.getTime()).to.equal(Date.parse(day.end));
					expect(date).to.equal(day.date);
					expect(a.getBerlinDay(end, -1).date).to.equal(day.date);
					expect(a.isEnwgActiveForDate(start, a.config)).to.equal(true);
					expect(a.isEnwgActiveForDate(new Date(start.getTime() - 1), a.config)).to.equal(false);
					let requestedDate;
					axios.post = async (_, payload) => {
						requestedDate = a.getBerlinDay(new Date(payload.variables.startAt)).date;
						return { status: 200, data: { data: { account: { property: { measurements: {
							edges: Array.from({ length: day.count + 2 }, (_, i) => ({ node: {
								startAt: new Date(start.getTime() + (i - 1) * 900000).toISOString(), value: '1',
							} })),
						} } } } } };
					};
					const octopus = await a.fetchOctopus(start, end);
					expect(requestedDate).to.equal(day.date);
					expect(octopus.total).to.equal(day.count);
					expect(octopus.rawIntervals).to.have.length(day.count);
					expect(new Set(octopus.rawIntervals.map(row => row.ts)).size).to.equal(day.count);
					expect(octopus.slots.GO.consumption).to.equal(day.go);
					expect(octopus.slots.STANDARD.consumption).to.equal(day.count - day.go);
					expect(octopus.enwgSlots.NT.consumption).to.equal(day.go);
					expect(octopus.totalCost).to.be.closeTo(day.go * 0.2 + (day.count - day.go) * 0.3, 1e-8);
					a.inexogyMeterId = 'test';
					a.fetchInexogyReadings = async (_, __, from, to) => {
						expect(from.getTime()).to.equal(start.getTime());
						expect(to.getTime()).to.equal(end.getTime());
						return Array.from({ length: day.count + 3 }, (_, i) => ({
							time: start.getTime() + (i - 1) * 900000, values: { energy: (i + 1) * 10000000000 },
						}));
					};
					const inexogy = await a.fetchInexogy(start, end);
					expect(inexogy.total).to.equal(day.count);
					expect(inexogy.rawIntervals).to.have.length(day.count);
					expect(inexogy.rawIntervals.at(-1).ts).to.equal(end.getTime());
					expect(inexogy.slots.GO.consumption).to.equal(day.go);
					expect(inexogy.enwgSlots.NT.consumption).to.equal(day.go);
					expect(inexogy.enwgSlots.ST.consumption).to.equal(day.count - day.go);
				} finally {
					axios.post = originalPost;
					if (originalTimezone === undefined) delete process.env.TZ;
					else process.env.TZ = originalTimezone;
				}
			});
		}
	}
});

describe('Octopus Heat activation windows', () => {
	const rates = [
		{ name: 'NIEDRIG', rateEuros: 0.1883, windows: [{ from: '02:00', to: '06:00' }, { from: '12:00', to: '16:00' }] },
		{ name: 'STANDARD', rateEuros: 0.258, windows: [{ from: '06:00', to: '12:00' }, { from: '16:00', to: '18:00' }, { from: '21:00', to: '02:00' }] },
		{ name: 'HOCH', rateEuros: 0.3, windows: [{ from: '18:00', to: '21:00' }] },
	];
	let a;
	let originalPost;
	beforeEach(() => {
		a = factory({});
		a.config = {};
		a.masterData = { isTimeOfUse: true, rates };
		originalPost = axios.post;
	});
	afterEach(() => { axios.post = originalPost; });

	it('preserves every activation rule from the master data API', async () => {
		a.octopusAuthToken = 'test';
		a.writeMasterDataStates = async () => {};
		axios.post = async () => ({ status: 200, data: { data: { account: { properties: [{
			id: 'property', electricityMalos: [{ agreements: [{
				isActive: true, product: { isTimeOfUse: true },
				unitRateInformation: {
					__typename: 'TimeOfUseProductUnitRateInformation',
					rates: rates.map(rate => ({ timeslotName: rate.name, latestGrossUnitRateCentsPerKwh: String(rate.rateEuros * 100),
						timeslotActivationRules: rate.windows.map(window => ({ activeFromTime: window.from, activeToTime: window.to })),
					})),
				},
			}] }],
		}] } } } });
		const data = await a.fetchOctopusMasterData();
		expect(data.rates.map(rate => rate.windows)).to.deep.equal(rates.map(rate => rate.windows));
	});

	it('assigns 8 low, 13 standard and 3 peak hours and calculates their costs', async () => {
		axios.post = async () => ({ status: 200, data: { data: { account: { property: { measurements: {
			edges: Array.from({ length: 96 }, (_,i) => ({ node: { startAt: new Date(2026, 10, 1, 0, i * 15).toISOString(), value: '0.25' } })),
		} } } } } });
		const result = await a.fetchOctopus(new Date(2026, 10, 1), new Date(2026, 10, 2));
		expect(result.total).to.equal(24);
		expect(result.slots.NIEDRIG.consumption).to.equal(8);
		expect(result.slots.STANDARD.consumption).to.equal(13);
		expect(result.slots.HOCH.consumption).to.equal(3);
		expect(result.totalCost).to.be.closeTo(8 * 0.1883 + 13 * 0.258 + 3 * 0.3, 1e-10);
	});

	it('does not treat a daily aggregate as a quarter hour even when raw data was requested', async () => {
		const start = new Date(2026, 10, 1);
		const end = new Date(2026, 10, 2);
		const node = { startAt: start.toISOString(), endAt: end.toISOString(), value: '15.17' };
		axios.post = async () => ({ status: 200, data: { data: { account: { property: { measurements: {
			edges: [{ node }],
		} } } } } });
		const result = await a.fetchOctopus(start, end, true);
		expect(result.total).to.equal(15.17);
		expect(result.repairPoints).to.deep.equal([]);
		node.endAt = new Date(+start + 900000).toISOString();
		expect((await a.fetchOctopus(start, end, true)).repairPoints).to.deep.equal([{ ts: +start, val: 15.17 }]);
	});

	it('uses the same windows for Inexogy interval consumption', async () => {
		a.inexogyMeterId = 'test';
		a.fetchInexogyReadings = async () => Array.from({ length: 97 }, (_, i) => ({
			time: new Date(2026, 10, 1, 0, i * 15).getTime(), values: { energy: (1 + i * 0.25) * 10000000000 },
		}));
		const result = await a.fetchInexogy(new Date(2026, 10, 1), new Date(2026, 10, 2));
		expect(result.slots.NIEDRIG.consumption).to.equal(8);
		expect(result.slots.STANDARD.consumption).to.equal(13);
		expect(result.slots.HOCH.consumption).to.equal(3);
	});

	it('does not fall back to the first tariff when no window matches', async () => {
		a.masterData.rates = [rates[0], rates[2]];
		const errors = [];
		a.log.error = message => errors.push(message);
		axios.post = async () => ({ status: 200, data: { data: { account: { property: { measurements: {
			edges: [{ node: { startAt: new Date(2026, 10, 1, 10).toISOString(), value: '1' } }],
		} } } } } });
		expect(await a.fetchOctopus(new Date(2026, 10, 1), new Date(2026, 10, 2))).to.equal(null);
		expect(errors[0]).to.include('No Octopus tariff window matches');
	});

	it('keeps legacy GO/standard and midnight boundaries working', () => {
		expect(a.rateMatchesHour({ from: '00:00', to: '05:00' }, 0)).to.equal(true);
		expect(a.rateMatchesHour({ from: '00:00', to: '05:00' }, 5)).to.equal(false);
		expect(a.rateMatchesHour({ from: '05:00', to: '00:00' }, 23.75)).to.equal(true);
		expect(a.rateMatchesHour(rates[1], 1.75)).to.equal(true);
		expect(a.rateMatchesHour(rates[1], 2)).to.equal(false);
	});
});

describe('§14a EnWG Tariff Resolution & Validation Tests', () => {
	describe('validateEnwgConfig', () => {
		it('should return valid if EnWG is disabled', () => {
			const config = { enwgEnabled: false };
			const result = adapter.validateEnwgConfig(config);
			expect(result.valid).to.be.true;
		});

		it('should return invalid if EnWG is enabled but no windows configured', () => {
			const config = { enwgEnabled: true, enwgTimeWindows: [] };
			const result = adapter.validateEnwgConfig(config);
			expect(result.valid).to.be.false;
			expect(result.error).to.include('No time windows configured');
		});

		it('should return valid for non-overlapping windows', () => {
			const config = {
				enwgEnabled: true,
				enwgTimeWindows: [
					{ tariff: 'NT', months: '*', startTime: '00:00', endTime: '06:00' },
					{ tariff: 'HT', months: '*', startTime: '22:00', endTime: '24:00' },
				],
			};
			const result = adapter.validateEnwgConfig(config);
			expect(result.valid).to.be.true;
		});

		it('should return invalid for overlapping windows within the same month', () => {
			const config = {
				enwgEnabled: true,
				enwgTimeWindows: [
					{ tariff: 'NT', months: '1,2,3', startTime: '12:00', endTime: '14:00' },
					{ tariff: 'ST', months: '3,4', startTime: '13:00', endTime: '15:00' },
				],
			};
			const result = adapter.validateEnwgConfig(config);
			expect(result.valid).to.be.false;
			expect(result.error).to.include('Overlap detected in month 3');
		});

		it('should handle wildcard * active months correctly', () => {
			const config = {
				enwgEnabled: true,
				enwgTimeWindows: [
					{ tariff: 'NT', months: '*', startTime: '12:00', endTime: '14:00' },
					{ tariff: 'ST', months: '6', startTime: '13:00', endTime: '15:00' },
				],
			};
			const result = adapter.validateEnwgConfig(config);
			expect(result.valid).to.be.false;
			expect(result.error).to.include('Overlap detected in month 6');
		});
	});

	describe('getEnwgTariffForTime', () => {
		const config = {
			enwgEnabled: true,
			enwgTimeWindows: [
				{ tariff: 'NT', months: '1,2,11,12', startTime: '00:00', endTime: '06:00' },
				{ tariff: 'HT', months: '1,2,11,12', startTime: '17:00', endTime: '19:00' },
			],
		};

		it('should return NT during winter months and late night', () => {
			const testDate = new Date(2026, 0, 15, 3, 30); // Jan 15th, 03:30
			const tariff = adapter.getEnwgTariffForTime(testDate, config);
			expect(tariff).to.equal('NT');
		});

		it('should return HT during winter months peak hours', () => {
			const testDate = new Date(2026, 0, 15, 18, 15); // Jan 15th, 18:15
			const tariff = adapter.getEnwgTariffForTime(testDate, config);
			expect(tariff).to.equal('HT');
		});

		it('should return ST during summer months even at late night (as NT is only winter)', () => {
			const testDate = new Date(2026, 5, 15, 3, 30); // June 15th, 03:30
			const tariff = adapter.getEnwgTariffForTime(testDate, config);
			expect(tariff).to.equal('ST');
		});
	});

	describe('getTariffSegmentsForDay', () => {
		const config = {
			enwgEnabled: true,
			enwgTimeWindows: [
				{ tariff: 'NT', months: '1,2,11,12', startTime: '00:00', endTime: '06:00' },
				{ tariff: 'HT', months: '1,2,11,12', startTime: '17:00', endTime: '19:00' },
			],
		};

		it('should group 15-minute slots into correct daily segments', () => {
			const testDate = new Date(2026, 0, 15); // Jan 15th
			const segments = adapter.getTariffSegmentsForDay(testDate, config);

			// Expected:
			// NT: 00:00 (0m) to 06:00 (360m)
			// HT: 17:00 (1020m) to 19:00 (1140m)
			// ST: 06:00 (360m) to 17:00 (1020m) AND 19:00 (1140m) to 24:00 (1440m)
			expect(segments.NT).to.have.lengthOf(1);
			expect(segments.NT[0]).to.deep.equal({ fromMin: 0, toMin: 360 });

			expect(segments.HT).to.have.lengthOf(1);
			expect(segments.HT[0]).to.deep.equal({ fromMin: 1020, toMin: 1140 });

			expect(segments.ST).to.have.lengthOf(2);
			expect(segments.ST[0]).to.deep.equal({ fromMin: 360, toMin: 1020 });
			expect(segments.ST[1]).to.deep.equal({ fromMin: 1140, toMin: 1440 });
		});
	});

	describe('isEnwgActiveForDate', () => {
		it('should return false if enwgEnabled is false', () => {
			adapter.enwgEnabled = false;
			const config = { enwgStartDate: '2026-01-01' };
			const result = adapter.isEnwgActiveForDate(new Date(2026, 0, 5), config);
			expect(result).to.be.false;
		});

		it('should return false if enwgStartDate is invalid format', () => {
			adapter.enwgEnabled = true;
			const config = { enwgStartDate: 'invalid-date' };
			const result = adapter.isEnwgActiveForDate(new Date(2026, 0, 5), config);
			expect(result).to.be.false;
		});

		it('should return true for dates >= enwgStartDate', () => {
			adapter.enwgEnabled = true;
			const config = { enwgStartDate: '2026-05-10' };

			expect(adapter.isEnwgActiveForDate(new Date(2026, 4, 9), config)).to.be.false; // May 9
			expect(adapter.isEnwgActiveForDate(new Date(2026, 4, 10), config)).to.be.true; // May 10
			expect(adapter.isEnwgActiveForDate(new Date(2026, 4, 11), config)).to.be.true; // May 11
		});
	});

	describe('getEnwgGridFees', () => {
		it('should calculate gross and net prices correctly when inputs are net', () => {
			const config = {
				enwgGridFeeSt: 0.10,
				enwgGridFeeNt: 0.05,
				enwgGridFeeHt: 0.15,
				enwgGridFeesAreGross: false,
			};
			const result = adapter.getEnwgGridFees(config);
			expect(result.ST.net).to.equal(0.10);
			expect(result.ST.gross).to.be.closeTo(0.119, 0.0001);
			expect(result.NT.net).to.equal(0.05);
			expect(result.NT.gross).to.be.closeTo(0.0595, 0.0001);
			expect(result.HT.net).to.equal(0.15);
			expect(result.HT.gross).to.be.closeTo(0.1785, 0.0001);
		});

		it('should calculate gross and net prices correctly when inputs are gross', () => {
			const config = {
				enwgGridFeeSt: 0.119,
				enwgGridFeeNt: 0.0595,
				enwgGridFeeHt: 0.1785,
				enwgGridFeesAreGross: true,
			};
			const result = adapter.getEnwgGridFees(config);
			expect(result.ST.gross).to.equal(0.119);
			expect(result.ST.net).to.be.closeTo(0.10, 0.0001);
			expect(result.NT.gross).to.equal(0.0595);
			expect(result.NT.net).to.be.closeTo(0.05, 0.0001);
			expect(result.HT.gross).to.equal(0.1785);
			expect(result.HT.net).to.be.closeTo(0.15, 0.0001);
		});

		it('should parse strings with dots or commas as decimal separators correctly', () => {
			const config = {
				enwgGridFeeSt: "0,10",
				enwgGridFeeNt: "0.05",
				enwgGridFeeHt: "  0,15  ",
				enwgGridFeesAreGross: false,
			};
			const result = adapter.getEnwgGridFees(config);
			expect(result.ST.net).to.equal(0.10);
			expect(result.NT.net).to.equal(0.05);
			expect(result.HT.net).to.equal(0.15);
		});
	});

	describe('getPeriodDates', () => {
		it('should return correct start and end dates for a standard period (start day 18)', () => {
			const date = new Date(2026, 4, 29); // May 29, 2026
			const period = adapter.getPeriodDates(date, 18);
			expect(period.start.getFullYear()).to.equal(2026);
			expect(period.start.getMonth()).to.equal(4); // May (0-indexed)
			expect(period.start.getDate()).to.equal(18);
			expect(period.end.getFullYear()).to.equal(2026);
			expect(period.end.getMonth()).to.equal(5); // June
			expect(period.end.getDate()).to.equal(17);
		});

		it('should return correct start and end dates when date is before the startDay in the month', () => {
			const date = new Date(2026, 4, 15); // May 15, 2026
			const period = adapter.getPeriodDates(date, 18);
			expect(period.start.getFullYear()).to.equal(2026);
			expect(period.start.getMonth()).to.equal(3); // April
			expect(period.start.getDate()).to.equal(18);
			expect(period.end.getFullYear()).to.equal(2026);
			expect(period.end.getMonth()).to.equal(4); // May
			expect(period.end.getDate()).to.equal(17);
		});

		it('should return correct start and end dates when startDay is 1 (calendar month)', () => {
			const date = new Date(2026, 4, 15); // May 15, 2026
			const period = adapter.getPeriodDates(date, 1);
			expect(period.start.getFullYear()).to.equal(2026);
			expect(period.start.getMonth()).to.equal(4); // May
			expect(period.start.getDate()).to.equal(1);
			expect(period.end.getFullYear()).to.equal(2026);
			expect(period.end.getMonth()).to.equal(4); // May
			expect(period.end.getDate()).to.equal(31);
		});
	});

	describe('aggregateHistory', () => {
		let RealDate;

		before(() => {
			RealDate = global.Date;
			// @ts-ignore
			global.Date = function (...args) {
				if (args.length === 0) {
					return new RealDate(2026, 4, 29); // May 29, 2026
				}
				// @ts-ignore
				return new RealDate(...args);
			};
			global.Date.now = () => new RealDate(2026, 4, 29).getTime();
			global.Date.UTC = RealDate.UTC;
			global.Date.parse = RealDate.parse;
		});

		after(() => {
			global.Date = RealDate;
		});

		it('keeps published periods through cooldowns and missing days, then resumes updates and cleanup', async () => {
			const a = factory({});
			a.namespace = 'octopus-energy-monitor.0';
			a.config = {billingPeriodStartDay: 18, retentionDays: 60};
			const objects = {}, states = {};
			const full = id => id.startsWith(a.namespace + '.') ? id : a.namespace + '.' + id;
			a.getStateAsync = async id => states[full(id)];
			a.setObjectNotExistsAsync = async (id, object) => { objects[full(id)] ||= object; };
			a.setStateAsync = async (id, state) => { states[full(id)] = state; };
			a.delObjectAsync = async id => { delete objects[full(id)]; delete states[full(id)]; };
			const put = (id, val) => {
				objects[full(id)] = {type:'state'};
				states[full(id)] = {val};
			};
			const rates = {rates: [{name:'GO'}], monthlyStandingCharge: 12};
			a.masterData = rates;
			for (let d = 18; d <= 28; d++) {
				const day = 'history.2026.05.' + d + '.octopus.';
				for (const [field, val] of Object.entries({dailyConsumption: 2, totalCost: 1, goConsumption: 2, goCost: 1})) {
					put(day + field, val);
				}
			}
			const run = () => a.aggregateHistory({...objects});
			const bases = ['octopus.periods.2026-05-18.', 'octopus.periods.current.'];
			await run();
			const day28 = 'history.2026.05.28.octopus.';
			put(day28 + 'goConsumption', 5);
			put(day28 + 'dailyConsumption', 5);
			for (const unavailable of [null, {rates: []}, {...rates, historicalDataIncomplete:true}]) {
				a.masterData = unavailable;
				await run();
				for (const base of bases) {
					expect(states[full(base + 'goConsumption')].val).to.equal(22);
					expect(states[full(base + 'totalConsumption')].val).to.equal(22);
				}
			}
			a.masterData = rates;
			put(day28 + 'dailyConsumption', null);
			await run();
			expect(states[full(bases[0] + 'totalConsumption')].val).to.equal(22);
			delete objects[full(day28 + 'dailyConsumption')];
			for (const base of bases) put(base + 'oldCost', 3);
			await run();
			for (const base of bases) {
				expect(states[full(base + 'goConsumption')].val).to.equal(22);
				expect(states[full(base + 'oldCost')].val).to.equal(3);
			}
			put(day28 + 'dailyConsumption', 5);
			await run();
			for (const base of bases) {
				expect(states[full(base + 'goConsumption')].val).to.equal(25);
				expect(states[full(base + 'oldCost')]).to.be.undefined;
			}
		});

		it('should group daily consumption into correct period folders and dynamically sum slots', async () => {
			const mockObjects = {};
			const mockStates = {};

			// Generate all 30 days for period 2026-04-18 to 2026-05-17
			const startGen = new Date(2026, 3, 18); // April 18
			const endGen = new Date(2026, 4, 17); // May 17
			const current = new Date(startGen);
			while (current <= endGen) {
				const y = current.getFullYear();
				const m = String(current.getMonth() + 1).padStart(2, '0');
				const d = String(current.getDate()).padStart(2, '0');
				const basePath = `octopus-energy-monitor.0.history.${y}.${m}.${d}.octopus`;

				mockObjects[`${basePath}.dailyConsumption`] = { type: 'state' };
				mockObjects[`${basePath}.totalCost`] = { type: 'state' };
				mockObjects[`${basePath}.goConsumption`] = { type: 'state' };
				mockObjects[`${basePath}.goCost`] = { type: 'state' };
				mockObjects[`${basePath}.standardConsumption`] = { type: 'state' };
				mockObjects[`${basePath}.standardCost`] = { type: 'state' };

				// Sum should end up as 10 consumption, 2 cost total
				mockStates[`${basePath}.dailyConsumption`] = { val: 0.33333333 };
				mockStates[`${basePath}.totalCost`] = { val: 0.06666667 };
				mockStates[`${basePath}.goConsumption`] = { val: 0.13333333 };
				mockStates[`${basePath}.goCost`] = { val: 0.01666667 };
				mockStates[`${basePath}.standardConsumption`] = { val: 0.2 };
				mockStates[`${basePath}.standardCost`] = { val: 0.05 };

				current.setDate(current.getDate() + 1);
			}

			// Add only one day for the next period (should be incomplete)
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.dailyConsumption'] = { type: 'state' };
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.totalCost'] = { type: 'state' };
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.goConsumption'] = { type: 'state' };
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.goCost'] = { type: 'state' };
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.standardConsumption'] = { type: 'state' };
			mockObjects['octopus-energy-monitor.0.history.2026.05.20.octopus.standardCost'] = { type: 'state' };

			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.dailyConsumption'] = { val: 15 };
			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.totalCost'] = { val: 3 };
			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.goConsumption'] = { val: 5 };
			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.goCost'] = { val: 0.6 };
			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.standardConsumption'] = { val: 10 };
			mockStates['octopus-energy-monitor.0.history.2026.05.20.octopus.standardCost'] = { val: 2.4 };

			const writtenStates = {};
			const deletedObjects = [];

			// Setup adapter mocks
			const anyAdapter = /** @type {any} */ (adapter);
			anyAdapter.namespace = 'octopus-energy-monitor.0';
			anyAdapter.config = {
				octopusEmail: '',
				octopusPassword: '',
				octopusAccount: '',
				octopusPropertyId: '',
				inexogyEmail: '',
				inexogyPassword: '',
				discrepancyThreshold: 0,
				updateInterval: 0,
				billingPeriodStartDay: 18
			};
			anyAdapter.masterData = {
				balance: 0,
				propertyId: '',
				tariffName: '',
				isTimeOfUse: true,
				meterNumber: '',
				meterId: '',
				mopName: '',
				dnoName: '',
				rates: [
					{ name: 'Go', rateEuros: 0.12 },
					{ name: 'Standard', rateEuros: 0.24 }
				],
				monthlyStandingCharge: 12.00
			};

			anyAdapter.getAdapterObjectsAsync = async () => {
				const fullObjects = {};
				for (const [key, obj] of Object.entries(mockObjects)) {
					fullObjects[key] = {
						_id: key,
						type: 'state',
						common: { name: key, type: 'number', role: 'value', read: true, write: false },
						native: {}
					};
				}
				return fullObjects;
			};
			anyAdapter.getStateAsync = async (id) => mockStates[id];
			anyAdapter.setObjectNotExistsAsync = async (id) => ({ id });
			anyAdapter.delObjectAsync = async (id) => { deletedObjects.push(id); };
			anyAdapter.setStateAsync = async (id, state) => {
				writtenStates[id] = state.val;
				return id;
			};

			await anyAdapter.aggregateHistory();

			// For the 2026-04-18 period (contains 2026.04.20):
			expect(writtenStates['octopus.periods.2026-04-18.startDate']).to.equal('2026-04-18');
			expect(writtenStates['octopus.periods.2026-04-18.endDate']).to.equal('2026-05-17');
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.totalConsumption'].toFixed(0))).to.equal(10);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.totalCost'].toFixed(0))).to.equal(2);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.totalCostWithStandingCharge'].toFixed(0))).to.equal(14);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.goConsumption'].toFixed(0))).to.equal(4);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.goCost'].toFixed(1))).to.equal(0.5);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.standardConsumption'].toFixed(0))).to.equal(6);
			expect(parseFloat(writtenStates['octopus.periods.2026-04-18.standardCost'].toFixed(1))).to.equal(1.5);

			// Check current month cost with standing charge dynamically
			const yesterday = new Date();
			yesterday.setDate(yesterday.getDate() - 1);
			yesterday.setHours(0, 0, 0, 0);
			const daysInCurrentMonth = new Date(yesterday.getFullYear(), yesterday.getMonth() + 1, 0).getDate();
			const elapsedDaysInMonth = yesterday.getDate();
			const expectedMonthStandingCharge = 12.00 * (elapsedDaysInMonth / daysInCurrentMonth);
			const expectedMonthCostWithStandingCharge = 4.13333339 + expectedMonthStandingCharge;

			expect(parseFloat(writtenStates['octopus.currentMonth.totalCostWithStandingCharge'].toFixed(2))).to.equal(
				parseFloat(expectedMonthCostWithStandingCharge.toFixed(2))
			);

			// The 2026-05-18 period is incomplete, so it must NOT be written
			expect(writtenStates['octopus.periods.2026-05-18.startDate']).to.be.undefined;
		});
	});

	describe('isDayCached (Issue #31)', () => {
		it('should return false if checkOctopus state is null or missing', () => {
			expect(adapter.isDayCached(null, null, false)).to.be.false;
			expect(adapter.isDayCached(undefined, null, false)).to.be.false;
		});

		it('should return false if Octopus consumption is 0 (delayed/missing data)', () => {
			expect(adapter.isDayCached({ val: 0 }, null, false)).to.be.false;
			expect(adapter.isDayCached({ val: '0' }, null, false)).to.be.false;
			expect(adapter.isDayCached({ val: 0.0 }, null, false)).to.be.false;
		});

		it('should return true if Octopus consumption is > 0 and Inexogy is disabled', () => {
			expect(adapter.isDayCached({ val: 12.345 }, null, false)).to.be.true;
			expect(adapter.isDayCached({ val: 0.001 }, null, false)).to.be.true;
		});

		it('should return false when Inexogy is enabled but has 0 or null consumption', () => {
			expect(adapter.isDayCached({ val: 12.345 }, null, true)).to.be.false;
			expect(adapter.isDayCached({ val: 12.345 }, { val: 0 }, true)).to.be.false;
			expect(adapter.isDayCached({ val: 12.345 }, { val: null }, true)).to.be.false;
		});

		it('should return true when both Octopus and Inexogy have consumption > 0', () => {
			expect(adapter.isDayCached({ val: 12.345 }, { val: 12.34 }, true)).to.be.true;
		});

		it('should return false if enwgConfigChanged is true and enwgActive is true', () => {
			expect(adapter.isDayCached({ val: 12.345 }, null, false, true, true)).to.be.false;
		});

		it('should return true if enwgConfigChanged is true but enwgActive is false', () => {
			expect(adapter.isDayCached({ val: 12.345 }, null, false, true, false)).to.be.true;
		});
	});
});
