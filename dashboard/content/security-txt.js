/**
 * /.well-known/security.txt (RFC 9116): where to report a security problem. The address is the one in the site's footer.
 * "Expires" is required and must lie ahead; it is worked out from today, so the file never goes out of date. Pure.
 */
export function securityTxt(now = new Date()) {
    const expires = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 6, 1));
    return [
        'Contact: mailto:support@certifriedmultitool.com',
        `Expires: ${expires.toISOString()}`,
        'Preferred-Languages: en',
        'Canonical: https://certifriedmultitool.com/.well-known/security.txt',
        '',
    ].join('\n');
}

export default { securityTxt };
