// weather.gov timing out now and then (about 3 times a day, checked every 3 minutes) is not logged as an error:
// it warns once after 3 checks in a row fail and says when it answers again. Other failures stay errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import WeatherManager from '../core/weather-manager.js';

const logs = [];
for (const level of ['error', 'warn', 'info', 'debug']) logger[level] = (msg) => logs.push([level, String(msg)]);
let dbFails = false;
pool.execute = async () => {
    if (dbFails) throw new Error('db down');
    return [[{ user_id: 'u1', zone_code: 'TXZ001', county_id: null }]];
};
const timeout = () => Object.assign(new Error('timeout of 15000ms exceeded'), { isAxiosError: true, code: 'ECONNABORTED' });
const realGet = axios.get;
test.after(() => { axios.get = realGet; });
const levels = () => logs.filter(([l]) => l !== 'debug').map(([l, m]) => `${l}: ${m}`);

test('timeouts: quiet for two checks, one warning on the third, nothing more until weather.gov answers', async () => {
    logs.length = 0; dbFails = false;
    const wm = new WeatherManager(null);
    logs.length = 0;
    axios.get = async () => { throw timeout(); };
    await wm.checkAlerts();
    await wm.checkAlerts();
    assert.deepEqual(levels(), []);
    await wm.checkAlerts();
    assert.equal(levels().length, 1);
    assert.match(levels()[0], /^warn: .*weather\.gov.*3 checks in a row/);
    await wm.checkAlerts();
    assert.equal(levels().length, 1, 'warned once');

    axios.get = async () => ({ data: { features: [] } });
    await wm.checkAlerts();
    assert.equal(levels().length, 2);
    assert.match(levels()[1], /^info: .*weather\.gov answers again/);
    assert.equal(wm.alertFetchFailures, 0);
});

test('a 5xx from weather.gov counts like a timeout; a 4xx and a database error are still errors', async () => {
    logs.length = 0; dbFails = false;
    const wm = new WeatherManager(null);
    logs.length = 0;
    axios.get = async () => { throw Object.assign(new Error('Request failed with status code 503'), { isAxiosError: true, response: { status: 503 } }); };
    await wm.checkAlerts();
    assert.deepEqual(levels(), []);

    axios.get = async () => { throw Object.assign(new Error('Request failed with status code 400'), { isAxiosError: true, response: { status: 400 } }); };
    await wm.checkAlerts();
    assert.match(levels().at(-1), /^error: \[WeatherManager\] Error fetching weather alerts/);

    dbFails = true;
    await wm.checkAlerts();
    assert.match(levels().at(-1), /^error: .*db down/);
});
