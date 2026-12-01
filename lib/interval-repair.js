'use strict';

const { checked } = require('./daily-export');

/**
 * Reconcile supplied interval values at their original timestamps.
 *
 * @param send History backend request
 * @param id Consumption series
 * @param start Inclusive Berlin day start (ms)
 * @param end Exclusive Berlin day end (ms)
 * @param intervals Measured intervals
 * @param source Inexogy timestamps mark the end of each reading interval
 */
async function repairIntervals(send, id, start, end, intervals, source = 'octopus') {
	const wanted = new Map();
	for (const { ts, val } of intervals) {
		const outsideDay = source === 'inexogy' ? ts <= start || ts > end : ts < start || ts >= end;
		if (
			!Number.isFinite(ts) ||
			outsideDay ||
			(source === 'octopus' && (ts - start) % 900000) ||
			!Number.isFinite(val) ||
			val < 0
		) {
			continue;
		}
		if (wanted.has(ts) && wanted.get(ts) !== val) {
			throw new Error(`Conflicting ${source} intervals`);
		}
		wanted.set(ts, val);
	}
	if (!wanted.size) {
		return;
	}
	const limit = 512;
	const response = await send('getHistory', {
		id,
		options: { start: start - 1, end: end + 1, aggregate: 'none', count: limit, limit, removeBorderValues: true },
	});
	if (response?.error || !Array.isArray(response?.result) || response.result.length >= limit) {
		throw new Error(response?.error || 'Incomplete interval history response');
	}
	const existing = new Map(response.result.map(point => [point.ts, point.val]));
	const inserts = [];
	const updates = [];
	for (const [ts, val] of wanted) {
		const point = { id, state: { ts, val, ack: true, q: 0 } };
		if (!existing.has(ts)) {
			inserts.push(point);
		} else if (existing.get(ts) !== val) {
			updates.push(point);
		}
	}
	if (inserts.length) {
		await checked(send, 'storeState', inserts);
	}
	if (updates.length) {
		const features = await send('features', {});
		if (!features?.supportedFeatures?.includes('update')) {
			throw new Error('History backend does not advertise interval updates');
		}
		for (const point of updates) {
			await checked(send, 'update', point);
		}
	}
}

module.exports = { repairIntervals };
