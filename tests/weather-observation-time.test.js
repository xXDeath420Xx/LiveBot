import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import WeatherManager, { observedAt } from '../core/weather-manager.js';

/*
 * /weather check current showed "<t:NaN:f>": wttr.in no longer sends the local date and time of a measurement, only the
 * time of day in UTC. No network: axios is a stand-in.
 */
const at = (iso) => Date.parse(iso) / 1000;

test('the time of day in UTC becomes a full time, also around midnight', () => {
    const now = Date.parse('2026-12-29T14:30:00Z');
    assert.equal(observedAt('02:19 PM', now), at('2026-12-29T14:19:00Z'));
    assert.equal(observedAt('12:05 PM', now), at('2026-12-29T12:05:00Z'));
    assert.equal(observedAt('12:05 AM', now), at('2026-12-29T00:05:00Z'));
    assert.equal(observedAt('11:50 PM', Date.parse('2026-12-29T00:10:00Z')), at('2026-12-28T23:50:00Z'), 'before midnight was yesterday');
    assert.equal(observedAt('02:31 PM', now), at('2026-12-29T14:31:00Z'), 'a clock that runs a minute ahead is not yesterday');
    for (const bad of [undefined, null, '', 'soon']) assert.equal(observedAt(bad, now), now / 1000);
});

test('the weather answer carries a time Discord can show', async () => {
    const real = axios.get;
    axios.get = async () => ({ data: {
        current_condition: [{ weatherDesc: [{ value: 'Rain' }], temp_F: '51', temp_C: '10', FeelsLikeF: '47', FeelsLikeC: '8', windspeedMiles: '9', humidity: '79', observation_time: '02:19 PM' }],
        nearest_area: [{ areaName: [{ value: 'A town' }], region: [{ value: 'A region' }], country: [{ value: 'A country' }] }],
    } });
    try {
        const weather = await new WeatherManager(null).getCurrentWeather('A town');
        assert.ok(Number.isInteger(weather.observationTime), String(weather.observationTime));
        assert.match(`<t:${weather.observationTime}:f>`, /^<t:\d{10}:f>$/);
    } finally { axios.get = real; }
});
