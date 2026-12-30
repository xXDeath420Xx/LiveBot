import test from 'node:test';
import assert from 'node:assert/strict';
import { browserName } from '../core/browser-name.js';

const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
test('browsers get the name people know them by, not the ones they imitate', () => {
    for (const [ua, name] of [
        [WIN, 'Chrome on Windows'],
        [`${WIN} OPR/142.0.0.0`, 'Opera on Windows'],
        [`${WIN} Edg/159.0.0.0`, 'Edge on Windows'],
        [`${WIN} Vivaldi/7.0`, 'Vivaldi on Windows'],
        ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0', 'Firefox on Windows'],
        ['Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0', 'Firefox on Linux'],
        ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
        ['Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36', 'Samsung Internet on Android'],
        ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15', 'Safari on Mac'],
        ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
        ['Mozilla/5.0 (iPad; CPU OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/159.0.4402.70 Version/27.0 Mobile/15E148 Safari/604.1', 'Edge on iPad'],
        ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/159.0 Mobile/15E148 Safari/604.1', 'Chrome on iPhone'],
        ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36', 'Chrome on ChromeOS'],
        ['Something/1.0 (Windows NT 10.0)', 'A browser on Windows'],
        ['', 'Unknown browser'], [null, 'Unknown browser'], ['<script>alert(1)</script>', 'Unknown browser'],
    ]) assert.equal(browserName(ua), name, String(ua));
});
