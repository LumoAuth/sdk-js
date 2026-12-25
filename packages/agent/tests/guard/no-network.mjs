// No test of the Guard may reach a host other than this machine.
//
// Import this file first in a Guard test file. A connection or a name lookup
// for a host that is not loopback throws, and it is also recorded: code under
// test may catch the error as "LumoAuth is unavailable", so the process ends
// with a failure if any test tried.

import dns from 'node:dns';
import net from 'node:net';

/** Every attempt to reach a host that is not this machine, as text. */
export const attempts = [];

const LOCAL_NAMES = new Set(['localhost', 'localhost.', 'ip6-localhost', 'ip6-loopback']);

export function isLocal(host) {
    if (host === undefined || host === null || host === '') return true; // Node's default is localhost
    if (typeof host !== 'string') return false;
    const name = host.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    if (LOCAL_NAMES.has(name)) return true;
    if (net.isIPv4(name)) return name.startsWith('127.');
    if (net.isIPv6(name)) return name === '::1' || /^::ffff:127\./.test(name) || /^(0+:){7}0*1$/.test(name);
    return false;
}

function refuse(what) {
    attempts.push(what);
    throw new Error(`a Guard test tried to reach a host that is not this machine: ${what}`);
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
    // connect(options[, cb]) | connect(port[, host][, cb]) | connect(path[, cb]) | connect([options, cb])
    let first = Array.isArray(args[0]) ? args[0][0] : args[0];
    let host;
    let local = false;
    if (first !== null && typeof first === 'object') {
        if (typeof first.path === 'string') local = true;
        host = first.host;
    } else if (typeof first === 'string' && Number.isNaN(Number(first))) {
        local = true; // a pipe or a Unix socket path
    } else {
        host = typeof args[1] === 'string' ? args[1] : undefined;
    }
    if (!local && !isLocal(host)) refuse(`connect ${String(host)}`);
    return connect.apply(this, args);
};

for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
    const real = dns[name];
    dns[name] = function guardedLookup(host, ...rest) {
        if (!isLocal(host)) refuse(`name lookup ${String(host)}`);
        return real.call(dns, host, ...rest);
    };
    if (dns.promises && typeof dns.promises[name] === 'function') {
        const realPromise = dns.promises[name];
        dns.promises[name] = function guardedLookupPromise(host, ...rest) {
            if (!isLocal(host)) refuse(`name lookup ${String(host)}`);
            return realPromise.call(dns.promises, host, ...rest);
        };
    }
}

process.on('exit', (code) => {
    if (attempts.length > 0) {
        process.stderr.write(`\nGuard tests tried to reach a host that is not this machine: ${JSON.stringify(attempts)}\n`);
        if (code === 0) process.exitCode = 1;
    }
});
