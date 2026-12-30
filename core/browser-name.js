/** A browser's user agent as something a person recognises: "Chrome on Windows". Pure; tests/browser-name.test.js. */
const BROWSERS = [
    [/\bDiscord\//, 'Discord'],
    [/\b(?:Edg|EdgA|EdgiOS)\//, 'Edge'],
    [/\b(?:OPR|OPiOS|OPT|Opera)\b/, 'Opera'],
    [/\bSamsungBrowser\//, 'Samsung Internet'],
    [/\bVivaldi\//, 'Vivaldi'],
    [/\bYaBrowser\//, 'Yandex Browser'],
    [/\b(?:DuckDuckGo|Ddg)\//, 'DuckDuckGo'],
    [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
    [/\b(?:Chrome|CriOS|Chromium)\//, 'Chrome'],
    [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];
const SYSTEMS = [
    [/\biPhone\b/, 'iPhone'],
    [/\biPad\b/, 'iPad'],
    [/\bAndroid\b/, 'Android'],
    [/\bCrOS\b/, 'ChromeOS'],
    [/\bWindows\b/, 'Windows'],
    [/\bMacintosh\b|\bMac OS X\b/, 'Mac'],
    [/\bLinux\b|\bX11\b/, 'Linux'],
];
const first = (list, ua) => list.find(([re]) => re.test(ua))?.[1] ?? null;

export function browserName(userAgent) {
    const ua = String(userAgent || '');
    const browser = first(BROWSERS, ua);
    const system = first(SYSTEMS, ua);
    if (browser && system) return `${browser} on ${system}`;
    return browser || (system ? `A browser on ${system}` : 'Unknown browser');
}

export default { browserName };
