/**
 * FortiGate networks (cmdb system/interface + system.dhcp/server): how the model's networks become
 * FortiOS interfaces. Mapped live on a FortiGate 80F with FortiOS 7.4.13 (2026-11-27):
 *
 * - A new network is a VLAN interface on the FortiGate's LAN interface (the one LAN-role port or
 *   hardware switch), named "vlan<id>" with the network's name as its alias: POST system/interface
 *   {name, vdom, type: "vlan", interface, vlanid, ip: "<address> <mask>", allowaccess: "ping",
 *   role: "lan", alias}. Every port of that interface carries it tagged.
 * - Its DHCP is a DHCP server of its own: POST system.dhcp/server {status, interface,
 *   default-gateway, netmask, ip-range: [{start-ip, end-ip}], lease-time (seconds), dns-service}.
 * - FortiOS can't change a VLAN's id or parent once made (error -522 / -37), refuses a VLAN id twice
 *   on one parent (-651) and overlapping subnets (-54), and removes an interface only once nothing
 *   uses it (-23; its DHCP server counts). It cuts a name to 15 characters and an alias to 25
 *   without saying so, and takes a lease of 300 to 8640000 seconds (or 0, no limit; the tools take
 *   5 to 10080 minutes).
 * - monitor system/object/usage (q_path=system, q_name=interface, mkey) lists what uses an interface.
 */

import { parseCidr, subnetsOverlap } from '../../utils/ipv4.js';
import { NetError, type Network } from '../model.js';
import { checkDhcp } from '../validate.js';

import { list, text, toCidr, type Raw } from './fortigateRules.js';

/** FortiOS keeps an interface alias to 25 characters (cutting a longer one without saying so). */
export const MAX_ALIAS = 25;
/** FortiOS takes 300 seconds or more; the shared check stops at 10080 minutes (seven days). */
export const MIN_LEASE_MINUTES = 5;
/** FortiOS's "no address". */
const NONE = '0.0.0.0';
/** What a new network answers to on the FortiGate itself: ping only, no administration. */
export const NEW_NETWORK_ACCESS = 'ping';
/** Interfaces a VLAN can sit on. */
const PARENT_TYPES = new Set(['physical', 'hard-switch', 'aggregate', 'redundant', 'switch']);
/** A quote, a backslash or a control character would travel on into the FortiGate's configuration. */
const UNSAFE = /["'\\\p{Cc}]/u;

export function checkAlias(name: string): string {
    const value = name.trim();
    if (value.length < 1 || value.length > MAX_ALIAS) throw new NetError('INVALID', `A network name on the FortiGate must be 1 to ${MAX_ALIAS} characters`);
    if (UNSAFE.test(value)) throw new NetError('INVALID', 'A network name on the FortiGate can\'t hold a quote, a backslash or a control character');
    return value;
}

/** The interface name of a new network on VLAN `vlan`. */
export const vlanInterfaceName = (vlan: number): string => `vlan${vlan}`;

/** "192.168.30.1/24" → "192.168.30.1 255.255.255.0". */
export function fortiAddress(cidr: string): string {
    const { ip, prefix } = parseCidr(cidr);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return `${ip} ${[24, 16, 8, 0].map((shift) => (mask >>> shift) & 255).join('.')}`;
}

/**
 * The interface a new VLAN goes on: the one LAN-role port, aggregate or hardware switch with an
 * address (FortiLink, which manages FortiSwitches, is not one). None or several: refused.
 */
export function lanParent(interfaces: Raw[]): Raw {
    const candidates = interfaces.filter(
        (raw) =>
            PARENT_TYPES.has(text(raw.type)) && text(raw.role) === 'lan' && toCidr(raw.ip) !== undefined && text(raw.name) !== 'fortilink' && text(raw.fortilink) !== 'enable'
    );
    if (candidates.length !== 1) {
        const which = candidates.length ? `several LAN interfaces (${candidates.map((c) => text(c.name)).join(', ')})` : 'no LAN-role interface with an address';
        throw new NetError('UNSUPPORTED', `This FortiGate has ${which}, so which one a new VLAN belongs on can't be told; create it in the FortiGate's UI`, { capability: 'networks.create' });
    }
    return candidates[0];
}

/** Every subnet configured on the FortiGate (WAN and unlisted interfaces too), but those of `except`. */
export function subnetsInUse(interfaces: Raw[], except?: string): Array<{ owner: string; cidr: string }> {
    return interfaces
        .filter((raw) => text(raw.name) !== except)
        .flatMap((raw) => [raw.ip, ...list(raw.secondaryip).map((s) => s.ip)].map((ip) => ({ owner: text(raw.name), cidr: toCidr(ip) })))
        .filter((s): s is { owner: string; cidr: string } => s.cidr !== undefined);
}

/** Refuses a subnet overlapping any other on the FortiGate (FortiOS refuses it too, error -54). */
export function checkFree(gateway: string, interfaces: Raw[], except?: string): void {
    const taken = subnetsInUse(interfaces, except).find((s) => subnetsOverlap(s.cidr, gateway));
    if (taken) throw new NetError('EXISTS', `${gateway} overlaps ${taken.cidr} on the FortiGate's interface '${taken.owner}'`);
}

/** The DHCP server fields for a network's DHCP (`gateway` with prefix); undefined when it is off. */
export function dhcpServerFields(gateway: string, dhcp: NonNullable<Network['dhcp']>): Raw | undefined {
    const checked = checkDhcp(gateway, dhcp);
    if (!checked.enabled) return undefined;
    const lease = checked.leaseMinutes;
    if (lease !== undefined && lease < MIN_LEASE_MINUTES) throw new NetError('INVALID', `The DHCP lease on a FortiGate must be ${MIN_LEASE_MINUTES} to 10080 minutes`);
    const [ip, mask] = fortiAddress(gateway).split(' ');
    // No DNS given keeps what the server has; an empty list goes back to the FortiGate's own DNS settings.
    const dns = checked.dns;
    return {
        'default-gateway': ip,
        netmask: mask,
        'ip-range': [{ 'start-ip': checked.range!.from, 'end-ip': checked.range!.to }],
        ...(lease !== undefined ? { 'lease-time': lease * 60 } : {}),
        // FortiOS 7.4 keeps four DNS servers: the ones not given are cleared, or an old one would stay.
        ...(dns === undefined ? {} : dns.length ? { 'dns-service': 'specify', 'dns-server1': dns[0], 'dns-server2': dns[1] ?? NONE, 'dns-server3': NONE, 'dns-server4': NONE } : { 'dns-service': 'default' }),
    };
}

/**
 * A FortiOS answer without its encrypted secrets ("ENC ..."): FortiOS encrypts them anew on every read
 * (a DHCP server's ddns-key, even unset), so they would make every read look changed.
 */
export function withoutSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutSecrets);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Raw).filter(([, v]) => !(typeof v === 'string' && v.startsWith('ENC '))).map(([key, v]) => [key, withoutSecrets(v)]));
    return value;
}

/** A FortiOS answer made fit to POST again: without the read-only keys FortiOS adds to each entry. */
export function restorable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(restorable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Raw).filter(([key]) => key !== 'q_origin_key').map(([key, v]) => [key, restorable(v)]));
    return value;
}

/**
 * What uses an interface (monitor system/object/usage `currently_using`), but its own DHCP servers
 * (`own`, removed with it), in words; policies by name.
 */
export function usersOf(usage: Raw[], own: string[], policies: Raw[]): string[] {
    return usage.flatMap((u) => {
        const what = `${text(u.path)}/${text(u.name)}`;
        const key = text(u.mkey);
        if (what === 'system.dhcp/server' && own.includes(key)) return [];
        if (what === 'firewall/policy') {
            const policy = policies.find((p) => text(p.policyid) === key);
            return [`policy ${key}${policy && text(policy.name) ? ` '${text(policy.name)}'` : ''}`];
        }
        if (what === 'system.dhcp/server') return [`DHCP server ${key}`];
        return [`${what} '${key}'`];
    });
}
