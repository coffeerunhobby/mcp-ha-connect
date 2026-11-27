/**
 * Networks (VLANs) on a FortiGate (net_createNetwork / net_updateNetwork / net_deleteNetwork), as
 * mapped live on a FortiGate 80F with FortiOS 7.4.13 (2026-11-27): a VLAN interface on the LAN
 * interface (POST cmdb system/interface) with a DHCP server of its own (POST system.dhcp/server).
 * FortiOS can't change a VLAN's id or parent (-522 / -37), refuses a VLAN id twice on one parent
 * (-651) and overlapping subnets (-54), and removes an interface only once nothing uses it (-23);
 * monitor system/object/usage says what does. A fake FortiGate keeps the interfaces, DHCP servers and
 * policies in memory, so every change is read back.
 */

import { describe, it, expect } from 'vitest';

import { FortiGateError, type FortiGateClient } from '../../src/fortigateClient/index.js';
import { FortiGateNetworkController } from '../../src/net/adapters/fortigate.js';
import { checkAlias, dhcpServerFields, fortiAddress, lanParent, restorable, subnetsInUse, usersOf, withoutSecrets } from '../../src/net/adapters/fortigateNetworks.js';
import { NetError, type Change, type Network } from '../../src/net/model.js';

import * as fx from './fixtures/fortigate.js';

type Raw = Record<string, unknown>;
type Write = { method: string; segments: string[]; body?: Raw; query?: Record<string, string | number> };

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const names = (v: unknown) => (Array.isArray(v) ? (v as Array<{ name: string }>).map((x) => x.name) : []);

/** A FortiGate holding fx's interfaces, DHCP servers and policies; writes change them. */
function fortigate(
    options: { interfaces?: Raw[]; servers?: Raw[]; serverHosts?: string[]; readOnly?: boolean; arp?: Raw[]; leases?: Raw[]; usage?: 'forbidden' | 'missing' } = {}
) {
    const state = {
        interfaces: clone(options.interfaces ?? fx.interfaces),
        servers: clone(options.servers ?? fx.dhcpServers),
        policies: clone(fx.policies),
    };
    const writes: Write[] = [];
    const hooks: {
        /** Throw instead of answering this write (n = its index among all writes). */
        failWrite?: (w: Write, n: number) => Error | undefined;
        /** Throw after storing this write (an answer that never came back). */
        loseAnswer?: (w: Write, n: number) => Error | undefined;
        /** Called after every read of the interfaces (to change the box between plan and apply). */
        afterInterfaceRead?: (n: number) => void;
        /** Store something else than asked. */
        tamper?: (w: Write) => void;
    } = {};
    let interfaceReads = 0;
    const fail = (message: string) => new FortiGateError(message);
    const cidr = (ip: unknown) => {
        const [a, m] = String(ip).split(' ');
        if (!a || a === '0.0.0.0') return undefined;
        const n = (s: string) => s.split('.').reduce((x, o) => x * 256 + Number(o), 0);
        const mask = n(m);
        return { net: n(a) & mask, mask };
    };
    const overlap = (x: unknown, y: unknown) => {
        const a = cidr(x);
        const b = cidr(y);
        if (!a || !b) return false;
        const mask = (a.mask & b.mask) >>> 0;
        return ((a.net & mask) >>> 0) === ((b.net & mask) >>> 0);
    };
    const usersOfInterface = (name: string) => [
        ...state.servers.filter((s) => s.interface === name).map((s) => ({ path: 'system.dhcp', name: 'server', mkey: String(s.id), attribute: 'interface' })),
        ...state.policies.filter((p) => [...names(p.srcintf), ...names(p.dstintf)].includes(name)).map((p) => ({ path: 'firewall', name: 'policy', mkey: String(p.policyid), attribute: 'srcintf' })),
        ...state.interfaces.filter((i) => i.interface === name).map((i) => ({ path: 'system', name: 'interface', mkey: String(i.name), attribute: 'interface' })),
    ];
    const client = {
        host: '192.168.0.126',
        serverAddresses: options.serverHosts ?? ['192.168.0.8'],
        readOnly: options.readOnly ?? false,
        cmdb: async (path: string, name: string) => {
            const key = `${path}/${name}`;
            if (key === 'system/interface') {
                const answer = { results: clone(state.interfaces) };
                const n = interfaceReads++;
                hooks.afterInterfaceRead?.(n);
                return answer;
            }
            // FortiOS re-encrypts secrets on every read: their text changes each time (an unset ddns-key too).
            if (key === 'system.dhcp/server') return { results: clone(state.servers).map((s) => ({ ...s, 'ddns-key': `ENC ${Math.random().toString(36).slice(2)}` })) };
            if (key === 'firewall/policy') return { results: clone(state.policies) };
            if (key === 'system/virtual-switch') return { results: clone(fx.virtualSwitch) };
            throw new Error(`unexpected cmdb ${key}`);
        },
        monitor: async (path: string, name: string, action?: string, query?: Record<string, string>) => {
            const key = `${path}/${name}${action ? `/${action}` : ''}`;
            if (key === 'system/dhcp') return { results: clone(options.leases ?? fx.dhcpLeases) };
            if (key === 'system/status') return { results: fx.systemStatus, serial: 'FGT80FTK00000001' };
            if (key === 'system/interface') return { results: clone(fx.liveInterfaces) };
            if (key === 'network/arp') return { results: clone(options.arp ?? fx.arp) };
            if (key === 'system/object/usage') {
                expect(query).toMatchObject({ q_path: 'system', q_name: 'interface' });
                if (options.usage === 'forbidden') throw new FortiGateError('forbidden', 'forbidden');
                if (options.usage === 'missing') return { results: { can_use: [] } };
                return { results: { can_use: [], currently_using: usersOfInterface(String(query!.mkey)) } };
            }
            throw new Error(`unexpected monitor ${key}`);
        },
        cmdbWrite: async (method: string, segments: string[], body?: Raw, query?: Record<string, string | number>) => {
            const w: Write = { method, segments, ...(body ? { body } : {}), ...(query ? { query } : {}) };
            writes.push(w);
            const n = writes.length - 1;
            const failure = hooks.failWrite?.(w, n);
            if (failure) throw failure;
            const [path, name, key] = segments;
            let mkey: string | undefined;
            if (`${path}/${name}` === 'system/interface') {
                if (method === 'POST') {
                    const b = body!;
                    if (state.interfaces.some((i) => i.name === b.name)) throw fail('exists (-5)');
                    if (state.interfaces.some((i) => i.type === 'vlan' && i.interface === b.interface && i.vlanid === b.vlanid)) throw fail('Failed to add VLAN interface in kernel (-651)');
                    if (state.interfaces.some((i) => overlap(i.ip, b.ip))) throw fail('Subnets overlap (-54)');
                    state.interfaces.push({ ...clone(b), name: String(b.name).slice(0, 15), alias: String(b.alias ?? '').slice(0, 25), status: 'up', mode: 'static' });
                    mkey = String(b.name);
                } else {
                    const index = state.interfaces.findIndex((i) => i.name === key);
                    if (index < 0) throw new FortiGateError('no such interface', 'notFound');
                    if (method === 'DELETE') {
                        if (usersOfInterface(key).length) throw fail(`The entry is used by other ${usersOfInterface(key).length} entries (-23)`);
                        state.interfaces.splice(index, 1);
                    } else {
                        if ('vlanid' in body! || 'interface' in body!) throw fail('VLAN ID, VLAN protocol, or physical interface cannot be changed once a VLAN has been created (-522)');
                        state.interfaces[index] = { ...state.interfaces[index], ...clone(body!) };
                    }
                    mkey = key;
                }
            } else if (`${path}/${name}` === 'system.dhcp/server') {
                if (method === 'POST') {
                    const id = body!.id !== undefined ? Number(body!.id) : Math.max(0, ...state.servers.map((s) => Number(s.id))) + 1;
                    if (state.servers.some((s) => Number(s.id) === id)) throw fail('exists (-5)');
                    state.servers.push({ 'lease-time': 604800, 'dns-service': 'default', 'reserved-address': [], ...clone(body!), id });
                    mkey = String(id);
                } else {
                    const index = state.servers.findIndex((s) => String(s.id) === key);
                    if (index < 0) throw new FortiGateError('no such server', 'notFound');
                    if (method === 'DELETE') state.servers.splice(index, 1);
                    else state.servers[index] = { ...state.servers[index], ...clone(body!) };
                    mkey = key;
                }
            } else throw new Error(`unexpected write ${segments.join('/')}`);
            hooks.tamper?.(w);
            const lost = hooks.loseAnswer?.(w, n);
            if (lost) throw lost;
            return mkey === undefined ? {} : { mkey };
        },
    };
    const adapter = new FortiGateNetworkController(client as unknown as FortiGateClient, { serverHosts: options.serverHosts ?? ['192.168.0.8'] });
    return { adapter, state, writes, hooks };
}

const lost = () => new FortiGateError('no answer', 'unreachable', true);
const value = (over: Partial<Extract<Change, { op: 'create'; kind: 'network' }>['value']> = {}) => ({
    name: 'Guests',
    purpose: 'normal' as const,
    vlan: 30,
    gateway: '192.168.30.1/24',
    dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' } },
    ipv6: false,
    isolated: false,
    ...over,
});
const create = (over: Parameters<typeof value>[0] = {}): Change => ({ op: 'create', kind: 'network', value: value(over) });
const update = (network: string, set: Extract<Change, { op: 'update'; kind: 'network' }>['value']['set']): Change => ({ op: 'update', kind: 'network', value: { ref: { name: network } , set } });
const remove = (network: string): Change => ({ op: 'delete', kind: 'network', ref: { name: network } });

async function run(f: ReturnType<typeof fortigate>, change: Change, options: { allowLockout?: boolean } = {}) {
    return await f.adapter.apply(await f.adapter.plan(change), options);
}
async function refused(promise: Promise<unknown>): Promise<NetError> {
    try {
        await promise;
    } catch (error) {
        if (error instanceof NetError) return error;
        throw error;
    }
    throw new Error('not refused');
}
/** A FortiGate with network 'Guests' (vlan30) made through the tools and nothing using it. */
async function withGuests(options: Parameters<typeof fortigate>[0] = {}) {
    const f = fortigate(options);
    await run(f, create());
    f.writes.length = 0;
    return f;
}

const BODY = { name: 'vlan30', vdom: 'root', type: 'vlan', interface: 'lan', vlanid: 30, ip: '192.168.30.1 255.255.255.0', allowaccess: 'ping', role: 'lan', alias: 'Guests' };
const SERVER = { status: 'enable', interface: 'vlan30', 'dns-service': 'default', 'default-gateway': '192.168.30.1', netmask: '255.255.255.0', 'ip-range': [{ 'start-ip': '192.168.30.100', 'end-ip': '192.168.30.200' }] };

describe('FortiGate networks: helpers', () => {
    it('writes an address with its mask', () => {
        expect(fortiAddress('192.168.30.1/24')).toBe('192.168.30.1 255.255.255.0');
        expect(fortiAddress('10.1.2.3/30')).toBe('10.1.2.3 255.255.255.252');
        expect(fortiAddress('10.0.0.1/8')).toBe('10.0.0.1 255.0.0.0');
    });

    it('takes a name of 1 to 25 characters without a quote, backslash or control character', () => {
        expect(checkAlias('  Guests ')).toBe('Guests');
        expect(checkAlias('x'.repeat(25))).toBe('x'.repeat(25));
        for (const bad of ['', '   ', 'x'.repeat(26), 'a"b', "a'b", 'a\\b', 'a\nb', 'a\tb']) expect(() => checkAlias(bad)).toThrow(NetError);
    });

    it('puts a VLAN on the one LAN-role port or switch with an address, never on FortiLink', () => {
        expect(lanParent(fx.interfaces).name).toBe('lan');
        const fortilinkOnly = fx.interfaces.filter((i) => i.name !== 'lan');
        expect(() => lanParent(fortilinkOnly)).toThrow(/no LAN-role interface/);
        const flagged = [...fortilinkOnly, { name: 'fl2', type: 'aggregate', role: 'lan', ip: '10.254.1.1 255.255.255.0', fortilink: 'enable' }];
        expect(() => lanParent(flagged)).toThrow(/no LAN-role interface/);
        const two = [...fx.interfaces, { name: 'lan2', type: 'physical', role: 'lan', ip: '192.168.9.1 255.255.255.0' }];
        expect(() => lanParent(two)).toThrow(/several LAN interfaces \(lan, lan2\)/);
        const unaddressed = [...fx.interfaces, { name: 'lan3', type: 'physical', role: 'lan', ip: '0.0.0.0 0.0.0.0' }];
        expect(lanParent(unaddressed).name).toBe('lan');
        const vlans = [...fx.interfaces, { name: 'v9', type: 'vlan', role: 'lan', ip: '192.168.9.1 255.255.255.0' }];
        expect(lanParent(vlans).name).toBe('lan');
    });

    it('knows every subnet on the box, secondary ones and WAN ones too', () => {
        const withSecondary = [...fx.interfaces, { name: 'x', type: 'physical', ip: '0.0.0.0 0.0.0.0', secondaryip: [{ id: 1, ip: '172.16.0.1 255.255.0.0' }] }];
        const all = subnetsInUse(withSecondary).map((s) => `${s.owner}:${s.cidr}`);
        expect(all).toEqual(expect.arrayContaining(['wan1:192.168.0.126/24', 'x:172.16.0.1/16', 'lan:192.168.1.99/24']));
        expect(subnetsInUse(withSecondary, 'lan').some((s) => s.owner === 'lan')).toBe(false);
    });

    it('turns DHCP into the server fields: a lease in seconds, DNS kept, given or back to the default', () => {
        const range = { from: '192.168.30.100', to: '192.168.30.200' };
        expect(dhcpServerFields('192.168.30.1/24', { enabled: false })).toBeUndefined();
        expect(dhcpServerFields('192.168.30.1/24', { enabled: true, range })).toEqual({
            'default-gateway': '192.168.30.1',
            netmask: '255.255.255.0',
            'ip-range': [{ 'start-ip': '192.168.30.100', 'end-ip': '192.168.30.200' }],
        });
        expect(dhcpServerFields('192.168.30.1/24', { enabled: true, range, leaseMinutes: 5, dns: ['9.9.9.9'] })).toMatchObject({ 'lease-time': 300, 'dns-service': 'specify', 'dns-server1': '9.9.9.9', 'dns-server2': '0.0.0.0', 'dns-server3': '0.0.0.0', 'dns-server4': '0.0.0.0' });
        expect(dhcpServerFields('192.168.30.1/24', { enabled: true, range, dns: ['9.9.9.9', '1.1.1.1'] })).toMatchObject({ 'dns-server2': '1.1.1.1' });
        expect(dhcpServerFields('192.168.30.1/24', { enabled: true, range, dns: [] })).toMatchObject({ 'dns-service': 'default' });
        expect(dhcpServerFields('192.168.30.1/24', { enabled: true, range, leaseMinutes: 10080 })).toMatchObject({ 'lease-time': 604800 });
        expect(() => dhcpServerFields('192.168.30.1/24', { enabled: true, range, leaseMinutes: 4 })).toThrow(/on a FortiGate must be 5 to 10080 minutes/);
        expect(() => dhcpServerFields('192.168.30.1/24', { enabled: true, range, leaseMinutes: 10081 })).toThrow(/2 to 10080 minutes/);
        expect(() => dhcpServerFields('192.168.30.1/24', { enabled: true })).toThrow(/give a range/);
    });

    it('leaves out the secrets FortiOS encrypts anew on every read', () => {
        expect(withoutSecrets([{ id: 1, 'ddns-key': 'ENC abc', name: 'ENCORE', list: [{ k: 'ENC x', v: 1 }] }])).toEqual([{ id: 1, name: 'ENCORE', list: [{ v: 1 }] }]);
    });

    it('makes an answer fit to POST again and names what uses an interface', () => {
        expect(restorable({ id: 3, q_origin_key: 3, 'ip-range': [{ id: 1, q_origin_key: 1, 'start-ip': 'a' }], s: 'x' })).toEqual({ id: 3, 'ip-range': [{ id: 1, 'start-ip': 'a' }], s: 'x' });
        const usage = [
            { path: 'system.dhcp', name: 'server', mkey: '7' },
            { path: 'system.dhcp', name: 'server', mkey: '8' },
            { path: 'firewall', name: 'policy', mkey: '5' },
            { path: 'firewall', name: 'policy', mkey: '9' },
            { path: 'router', name: 'static', mkey: '2' },
        ];
        expect(usersOf(usage, ['7'], fx.policies)).toEqual(['DHCP server 8', "policy 5 'block IoT to LAN'", 'policy 9', "router/static '2'"]);
    });
});

describe('FortiGate networks: create', () => {
    it('says it can make networks, unless read-only', async () => {
        expect((await fortigate().adapter.capabilities()).networks).toEqual({ create: 'native', isolation: 'unsupported', ipv6: 'unsupported', guestPurpose: 'unsupported' });
        expect((await fortigate({ readOnly: true }).adapter.capabilities()).networks.create).toBe('unsupported');
        const e = await refused(fortigate({ readOnly: true }).adapter.plan(create()));
        expect(e.code).toBe('UNSUPPORTED');
        expect(e.details.capability).toBe('networks');
    });

    it('plans a VLAN on the LAN switch with a DHCP server: the steps, what it does, nothing written', async () => {
        const f = fortigate();
        const plan = await f.adapter.plan(create());
        expect(plan.steps).toEqual([
            { action: 'create', object: 'fortigate.system/interface', name: 'vlan30', detail: "'Guests', VLAN 30 on lan, 192.168.30.1/24" },
            { action: 'create', object: 'fortigate.system.dhcp/server', name: 'vlan30', detail: '192.168.30.100-192.168.30.200' },
        ]);
        expect(plan.effects).toEqual([
            "Network 'Guests' (interface vlan30) on VLAN 30, 192.168.30.1/24, carried tagged by every port of 'lan'. DHCP hands out 192.168.30.100-192.168.30.200.",
            'The FortiGate answers ping on it and nothing else: it is not administered from there.',
            'Nothing passes between it and the other networks or the internet until a policy allows it (net_createRule).',
        ]);
        expect(plan.wouldLockOut).toEqual([]);
        expect(plan.basis).toMatch(/^[0-9a-f]{16}$/);
        expect(f.writes).toEqual([]);
    });

    it('writes the interface, then its DHCP server, and reads the network back', async () => {
        const f = fortigate();
        const result = await run(f, create());
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([
            ['POST', 'system/interface'],
            ['POST', 'system.dhcp/server'],
        ]);
        expect(f.writes[0].body).toEqual(BODY);
        expect(f.writes[1].body).toEqual(SERVER);
        expect(result.object).toEqual({
            id: 'vlan30',
            name: 'Guests',
            purpose: 'normal',
            vlan: 30,
            gateway: '192.168.30.1/24',
            dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 10080 },
            ipv6: false,
            isolated: false,
            protected: false,
        });
        expect(result.warnings).toBeUndefined();
        expect((await f.adapter.listPorts()).find((p) => p.name === 'internal1')?.networks?.tagged).toEqual([{ id: 'iot' }, { id: 'vlan30' }]);
    });

    it('without DHCP writes only the interface; a lease and DNS given are written and read back', async () => {
        const f = fortigate();
        const off = await run(f, create({ dhcp: { enabled: false } }));
        expect(f.writes).toHaveLength(1);
        expect((off.object as Network).dhcp).toEqual({ enabled: false });
        const g = fortigate();
        const on = await run(g, create({ dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 60, dns: ['9.9.9.9'] } }));
        expect(g.writes[1].body).toMatchObject({ 'lease-time': 3600, 'dns-service': 'specify', 'dns-server1': '9.9.9.9' });
        expect((on.object as Network).dhcp).toEqual({ enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 60, dns: ['9.9.9.9'] });
        const h = fortigate();
        await run(h, create({ dhcp: undefined }));
        expect(h.writes).toHaveLength(1);
    });

    it('works without MCP_SERVER_ADDRESSES: a new network cuts nobody off', async () => {
        const f = fortigate({ serverHosts: [] });
        await run(f, create());
        expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(true);
    });

    it('refuses what the FortiGate has no setting for', async () => {
        const f = fortigate();
        for (const [over, capability] of [
            [{ purpose: 'guest' as const }, 'networks.guestPurpose'],
            [{ purpose: 'vlanOnly' as const }, 'networks.guestPurpose'],
            [{ isolated: true }, 'networks.isolation'],
            [{ ipv6: true }, 'networks.ipv6'],
        ] as const) {
            const e = await refused(f.adapter.plan(create(over)));
            expect(e.code).toBe('UNSUPPORTED');
            expect(e.details.capability).toBe(capability);
        }
        expect(f.writes).toEqual([]);
    });

    it('refuses a bad name, VLAN, address or lease before anything is written', async () => {
        const f = fortigate();
        for (const over of [{ name: 'x'.repeat(26) }, { name: 'a"b' }, { vlan: 1 }, { vlan: 4091 }, { gateway: '192.168.30.0/24' }, { gateway: '192.168.30.1' }, { gateway: undefined }]) {
            expect((await refused(f.adapter.plan(create(over)))).code).toBe('INVALID');
        }
        const lease = await refused(f.adapter.plan(create({ dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 3 } })));
        expect(lease.message).toMatch(/5 to 10080 minutes/);
        expect(f.writes).toEqual([]);
    });

    it('refuses a name, VLAN, interface name or subnet already taken', async () => {
        const extra = { name: 'vlan31', vdom: 'root', type: 'vlan', role: 'wan', interface: 'wan2', vlanid: 31, ip: '0.0.0.0 0.0.0.0' };
        const upper = { ...extra, name: 'VLAN32', vlanid: 32 };
        const f = fortigate({ interfaces: [...fx.interfaces, extra, upper] });
        const cases: Array<[Parameters<typeof value>[0], RegExp]> = [
            [{ name: 'home lan' }, /named 'Home LAN' already exists/],
            [{ vlan: 20 }, /VLAN 20 is already on 'lan' \(interface 'iot'\)/],
            [{ vlan: 31 }, /already has an interface named 'vlan31'/],
            [{ vlan: 32 }, /already has an interface named 'vlan32'/],
            [{ gateway: '192.168.0.1/24' }, /overlaps 192\.168\.0\.126\/24 on the FortiGate's interface 'wan1'/],
            [{ gateway: '192.168.20.129/25' }, /overlaps 192\.168\.20\.1\/24 on the FortiGate's interface 'iot'/],
            [{ gateway: '10.0.0.1/8' }, /overlaps .* 'dmz'/],
        ];
        for (const [over, message] of cases) {
            const e = await refused(f.adapter.plan(create(over)));
            expect(e.code).toBe('EXISTS');
            expect(e.message).toMatch(message);
        }
        expect(f.writes).toEqual([]);
    });

    it('refuses when which interface a VLAN belongs on can\'t be told', async () => {
        const two = [...fx.interfaces, { name: 'lan2', vdom: 'root', type: 'physical', role: 'lan', ip: '192.168.9.1 255.255.255.0' }];
        const e = await refused(fortigate({ interfaces: two }).adapter.plan(create()));
        expect(e.code).toBe('UNSUPPORTED');
        expect(e.details.capability).toBe('networks.create');
    });

    it('puts the VLAN in its parent interface\'s VDOM', async () => {
        const inOther = fx.interfaces.map((i) => (i.name === 'lan' ? { ...i, vdom: 'home' } : i));
        const f = fortigate({ interfaces: inOther });
        await run(f, create());
        expect(f.writes[0].body).toMatchObject({ vdom: 'home' });
    });

    it('a DHCP server the FortiGate surely refused: the interface is removed again, the refusal comes back', async () => {
        const f = fortigate();
        f.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? new FortiGateError('bad range (-8)') : undefined);
        await expect(run(f, create())).rejects.toThrow(/bad range/);
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([
            ['POST', 'system/interface'],
            ['POST', 'system.dhcp/server'],
            ['DELETE', 'system/interface/vlan30'],
        ]);
        expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(false);
    });

    it('a DHCP server whose answer got lost: it and the interface are removed again', async () => {
        const f = fortigate();
        f.hooks.loseAnswer = (w) => (w.method === 'POST' && w.segments[0] === 'system.dhcp' ? lost() : undefined);
        await expect(run(f, create())).rejects.toThrow(/nothing of it was kept/);
        expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(false);
        expect(f.state.servers.map((s) => s.interface)).toEqual(['lan', 'iot']);
    });

    it('an interface whose answer got lost: it is removed again; one surely refused needs nothing undone', async () => {
        const f = fortigate();
        f.hooks.loseAnswer = (w) => (w.method === 'POST' && w.segments[1] === 'interface' ? lost() : undefined);
        await expect(run(f, create())).rejects.toThrow(/nothing of it was kept/);
        expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(false);
        const g = fortigate();
        g.hooks.failWrite = (w) => (w.segments[1] === 'interface' ? new FortiGateError('refused') : undefined);
        await expect(run(g, create())).rejects.toThrow(/refused/);
        expect(g.writes).toHaveLength(1);
        const h = fortigate();
        h.hooks.failWrite = (w) => (w.segments[1] === 'interface' ? lost() : undefined);
        await expect(run(h, create())).rejects.toThrow(/nothing of it was kept/);
        expect(h.writes).toHaveLength(1);
    });

    it('never removes an interface of that name that isn\'t the one written', async () => {
        // Someone else's vlan30 now: on another VLAN, another parent or another address.
        for (const other of [{ vlanid: 99 }, { interface: 'dmz' }, { ip: '192.168.30.2 255.255.255.0' }, { ip: '192.168.30.1 255.255.255.128' }]) {
            const f = fortigate();
            f.hooks.loseAnswer = (w, n) => {
                if (n !== 0) return undefined;
                f.state.interfaces = f.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, ...other } : i));
                return lost();
            };
            const e = await refused(run(f, create()));
            expect(e.code).toBe('CONFLICT');
            expect(e.message).toMatch(/may be left/);
            expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(true);
            expect(f.writes.filter((w) => w.method === 'DELETE')).toEqual([]);
        }
    });

    it('the undo leaves the DHCP servers of an interface of that name that isn\'t the one written', async () => {
        const f = fortigate();
        f.hooks.loseAnswer = (w, n) => {
            if (n !== 0) return undefined;
            // Someone else's vlan30 and its DHCP server, instead of this one.
            f.state.interfaces = f.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, vlanid: 99 } : i));
            f.state.servers.push({ id: 9, status: 'enable', interface: 'vlan30', 'ip-range': [], 'reserved-address': [] });
            return lost();
        };
        expect((await refused(run(f, create()))).code).toBe('CONFLICT');
        expect(f.state.servers.some((s) => s.id === 9)).toBe(true);
        expect(f.writes.filter((w) => w.method === 'DELETE')).toEqual([]);
    });

    it('the undo removes only its own DHCP server: one someone else adds on the new interface stays (and so does the interface)', async () => {
        const other = { id: 9, status: 'enable', interface: 'vlan30', 'default-gateway': '192.168.30.1', netmask: '255.255.255.0', 'ip-range': [{ 'start-ip': '192.168.30.5', 'end-ip': '192.168.30.9' }], 'reserved-address': [] };
        // Its own refused for sure: nothing of a server is removed, not even one saying the same.
        const f = fortigate();
        f.hooks.failWrite = (w) => {
            if (!(w.method === 'POST' && w.segments[0] === 'system.dhcp')) return undefined;
            f.state.servers.push({ ...clone(other), 'ip-range': clone(SERVER['ip-range']) });
            return new FortiGateError('refused');
        };
        expect((await refused(run(f, create()))).code).toBe('CONFLICT');
        expect(f.state.servers.some((s) => s.id === 9)).toBe(true);
        expect(f.writes.some((w) => w.method === 'DELETE' && w.segments[0] === 'system.dhcp')).toBe(false);
        // Its own stored without an answer: that one (saying what was written) goes, the other stays.
        const g = fortigate();
        g.hooks.loseAnswer = (w) => {
            if (!(w.method === 'POST' && w.segments[0] === 'system.dhcp')) return undefined;
            g.state.servers.push(clone(other));
            return lost();
        };
        expect((await refused(run(g, create()))).code).toBe('CONFLICT');
        expect(g.state.servers.filter((s) => s.interface === 'vlan30').map((s) => s.id)).toEqual([9]);
    });

    it('without its answer, its own DHCP server is the one on the new interface saying what was written', async () => {
        const server = (over: Raw) => ({ status: 'enable', interface: 'vlan30', 'default-gateway': '192.168.30.1', netmask: '255.255.255.0', 'ip-range': clone(SERVER['ip-range']), 'reserved-address': [], ...over });
        const decoys = [server({ id: 20, interface: 'iot' }), server({ id: 21, 'default-gateway': '192.168.30.2' }), server({ id: 22, netmask: '255.255.255.128' }), server({ id: 23, 'ip-range': [{ 'start-ip': '192.168.30.100', 'end-ip': '192.168.30.201' }] })];
        const f = fortigate();
        f.hooks.loseAnswer = (w) => {
            if (!(w.method === 'POST' && w.segments[0] === 'system.dhcp')) return undefined;
            f.state.servers.push(...clone(decoys));
            return lost();
        };
        expect((await refused(run(f, create()))).code).toBe('CONFLICT');
        expect(f.state.servers.map((s) => s.id).sort()).toEqual([1, 2, 20, 21, 22, 23]);
        // Two saying the same: which is this one can't be told, nothing is removed.
        const g = fortigate();
        g.hooks.loseAnswer = (w) => {
            if (!(w.method === 'POST' && w.segments[0] === 'system.dhcp')) return undefined;
            g.state.servers.push(server({ id: 24 }));
            return lost();
        };
        expect((await refused(run(g, create()))).code).toBe('CONFLICT');
        expect(g.writes.filter((w) => w.method === 'DELETE')).toEqual([]);
    });

    it('the undo removes only DHCP servers on the new interface, and checks the interface is gone', async () => {
        // One someone adds on iot meanwhile stays.
        const f = fortigate();
        f.hooks.loseAnswer = (w) => {
            if (!(w.method === 'POST' && w.segments[0] === 'system.dhcp')) return undefined;
            f.state.servers.push({ id: 9, status: 'enable', interface: 'iot', 'ip-range': [], 'reserved-address': [] });
            return lost();
        };
        await expect(run(f, create())).rejects.toThrow(/nothing of it was kept/);
        expect(f.state.servers.map((s) => s.id).sort()).toEqual([1, 2, 9]);
        expect(f.writes.filter((w) => w.method === 'DELETE').map((w) => w.segments.join('/'))).toEqual(['system.dhcp/server/3', 'system/interface/vlan30']);
        // An interface still there after its removal: not undone.
        const g = fortigate();
        g.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? new FortiGateError('refused') : undefined);
        g.hooks.tamper = (w) => {
            if (w.method === 'DELETE' && w.segments[1] === 'interface') g.state.interfaces.push({ ...BODY, status: 'up' });
        };
        expect((await refused(run(g, create()))).code).toBe('CONFLICT');
    });

    it('a half-made network that can\'t be removed again is a CONFLICT naming what may be left', async () => {
        const f = fortigate();
        f.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' || w.method === 'DELETE' ? new FortiGateError('refused') : undefined);
        const e = await refused(run(f, create()));
        expect(e.code).toBe('CONFLICT');
        expect(e.message).toMatch(/interface vlan30 and its DHCP server may be left/);
    });

    it('a DHCP server stored on it by the failed attempt is removed with it, one there before is not', async () => {
        const f = fortigate();
        f.hooks.loseAnswer = (w) => (w.method === 'POST' && w.segments[0] === 'system.dhcp' ? lost() : undefined);
        await expect(run(f, create())).rejects.toThrow(/nothing of it was kept/);
        expect(f.writes.map((w) => [w.method, w.segments.join('/')]).slice(2)).toEqual([
            ['DELETE', 'system.dhcp/server/3'],
            ['DELETE', 'system/interface/vlan30'],
        ]);
    });

    it('stored as something else is a CONFLICT', async () => {
        const f = fortigate();
        f.hooks.tamper = (w) => {
            if (w.segments[1] === 'interface') f.state.interfaces = f.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, alias: 'Other' } : i));
        };
        expect((await refused(run(f, create()))).code).toBe('CONFLICT');
        const g = fortigate();
        g.hooks.tamper = (w) => {
            if (w.segments[0] === 'system.dhcp') g.state.servers = g.state.servers.map((s) => (s.interface === 'vlan30' ? { ...s, 'ip-range': [{ 'start-ip': '192.168.30.100', 'end-ip': '192.168.30.150' }] } : s));
        };
        expect((await refused(run(g, create()))).code).toBe('CONFLICT');
        const h = fortigate();
        h.hooks.tamper = (w) => {
            if (w.segments[0] === 'system.dhcp') h.state.interfaces = h.state.interfaces.map((i) => (i.name === 'iot' ? { ...i, alias: 'changed' } : i));
        };
        expect((await refused(run(h, create()))).message).toMatch(/shows something else/);
        // A lease given is read back; one stored otherwise is a CONFLICT.
        const k = fortigate();
        k.hooks.tamper = (w) => {
            if (w.segments[0] === 'system.dhcp') k.state.servers = k.state.servers.map((s) => (s.interface === 'vlan30' ? { ...s, 'lease-time': 600 } : s));
        };
        const range = { from: '192.168.30.100', to: '192.168.30.200' };
        expect((await refused(run(k, create({ dhcp: { enabled: true, range, leaseMinutes: 60 } })))).code).toBe('CONFLICT');
        // Another network that appears meanwhile.
        const m = fortigate();
        m.hooks.tamper = (w) => {
            if (w.segments[0] === 'system.dhcp') m.state.interfaces.push({ name: 'vlan40', type: 'vlan', role: 'lan', interface: 'lan', vlanid: 40, ip: '192.168.40.1 255.255.255.0' });
        };
        expect((await refused(run(m, create()))).code).toBe('CONFLICT');
    });

    it('the basis stays the same while nothing changes, though FortiOS re-encrypts its secrets on every read', async () => {
        const f = await withGuests();
        for (const change of [create({ vlan: 31, name: 'x', gateway: '192.168.31.1/24', dhcp: { enabled: false } }), remove('Guests'), update('Guests', { dhcp: { enabled: false } })]) {
            expect((await f.adapter.plan(change)).basis).toBe((await f.adapter.plan(change)).basis);
        }
    });

    it('a FortiGate changed between plan and apply: nothing is written', async () => {
        const f = fortigate();
        const plan = await f.adapter.plan(create());
        f.state.interfaces.push({ name: 'new', type: 'physical', ip: '0.0.0.0 0.0.0.0' });
        expect((await refused(f.adapter.apply(plan))).code).toBe('CONFLICT');
        expect(f.writes).toEqual([]);
    });

    it('reading back that fails is only a warning', async () => {
        const f = fortigate();
        f.hooks.afterInterfaceRead = (n) => {
            if (n === 1) f.hooks.afterInterfaceRead = () => {
                throw new FortiGateError('gone', 'unreachable');
            };
        };
        const result = await run(f, create());
        expect(result.warnings?.[0]).toMatch(/reading it back failed/);
    });
});

describe('FortiGate networks: delete', () => {
    it('removes a VLAN network: its DHCP server first, then the interface', async () => {
        const f = await withGuests();
        const plan = await f.adapter.plan(remove('Guests'));
        expect(plan.steps).toEqual([
            { action: 'delete', object: 'fortigate.system.dhcp/server', name: 'vlan30', detail: 'DHCP server 3' },
            { action: 'delete', object: 'fortigate.system/interface', name: 'vlan30', detail: "'Guests', VLAN 30" },
        ]);
        expect(plan.effects).toEqual(["Network 'Guests' (interface vlan30, VLAN 30, 192.168.30.1/24) is removed, with its DHCP server."]);
        const result = await f.adapter.apply(plan);
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([
            ['DELETE', 'system.dhcp/server/3'],
            ['DELETE', 'system/interface/vlan30'],
        ]);
        expect(result).toEqual({ applied: true, owned: [] });
        expect((await f.adapter.listNetworks()).map((n) => n.id)).toEqual(['dmz', 'lan', 'iot', 'fortilink']);
    });

    it('a network without a DHCP server is just removed', async () => {
        const f = fortigate();
        await run(f, create({ dhcp: { enabled: false } }));
        f.writes.length = 0;
        await run(f, remove('Guests'));
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([['DELETE', 'system/interface/vlan30']]);
    });

    it('refuses one still in use, naming what uses it', async () => {
        const f = fortigate();
        const e = await refused(f.adapter.plan(remove('iot')));
        expect(e.code).toBe('IN_USE');
        expect(e.details.users).toEqual(["policy 5 'block IoT to LAN'"]);
        const g = await withGuests();
        g.state.servers = g.state.servers.map((s) => (s.interface === 'vlan30' ? { ...s, 'reserved-address': [{ id: 1, type: 'mac', mac: '02:00:00:00:00:99', ip: '192.168.30.9' }] } : s));
        g.state.interfaces = g.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, secondaryip: [{ id: 1, ip: '10.30.0.1 255.255.255.0' }] } : i));
        const h = await refused(g.adapter.plan(remove('Guests')));
        expect(h.details.users).toEqual(['the DHCP entry for 02-00-00-00-00-99', 'its secondary subnet 10.30.0.1/24']);
        expect(g.writes).toEqual([]);
    });

    it('refuses when the FortiGate doesn\'t say what uses it', async () => {
        for (const usage of ['forbidden', 'missing'] as const) {
            const f = await withGuests({ usage });
            const e = await refused(f.adapter.plan(remove('Guests')));
            expect(e.code).toBe('UNSUPPORTED');
            expect(e.message).toMatch(/doesn't say what uses 'vlan30'/);
        }
    });

    it('never removes a port or switch, a secondary subnet, or a network that may hold this server', async () => {
        const f = fortigate();
        const lan = await refused(f.adapter.plan(remove('Home LAN')));
        expect(lan.code).toBe('UNSUPPORTED');
        expect(lan.message).toMatch(/port or switch 'lan' itself, not a VLAN/);
        const sec = fortigate({ interfaces: fx.interfaces.map((i) => (i.name === 'dmz' ? { ...i, secondaryip: [{ id: 2, ip: '172.16.5.1 255.255.255.0' }] } : i)) });
        const s = await refused(sec.adapter.plan(remove('dmz (secondary 2)')));
        expect(s.code).toBe('UNSUPPORTED');
        expect(s.message).toMatch(/secondary subnet/);
        const holding = await withGuests({ serverHosts: ['192.168.30.5'] });
        expect((await refused(holding.adapter.plan(remove('Guests')))).code).toBe('PROTECTED');
        const unknown = await withGuests({ serverHosts: [] });
        const u = await refused(unknown.adapter.plan(remove('Guests')));
        expect(u.code).toBe('PROTECTED');
        expect(u.message).toMatch(/MCP_SERVER_ADDRESSES isn't set/);
    });

    it('a lease of a device not online cuts nobody off', async () => {
        const f = await withGuests({ leases: [...fx.dhcpLeases, { ip: '192.168.30.120', mac: '02:00:00:00:00:30', interface: 'vlan30', status: 'leased' }] });
        expect((await f.adapter.plan(remove('Guests'))).wouldLockOut).toEqual([]);
    });

    it('a device coming online after the dry run is a CONFLICT, even with allowLockout', async () => {
        const arp = [...fx.arp, { ip: '192.168.30.120', mac: '02:00:00:00:00:30', interface: 'vlan30' }];
        const f = await withGuests({ arp });
        const plan = await f.adapter.plan(remove('Guests'));
        arp.push({ ip: '192.168.30.121', mac: '02:00:00:00:00:31', interface: 'vlan30' });
        expect((await refused(f.adapter.apply(plan, { allowLockout: true }))).code).toBe('CONFLICT');
        expect(f.writes).toEqual([]);
    });

    it('devices online on it need allowLockout', async () => {
        const f = await withGuests({ arp: [...fx.arp, { ip: '192.168.30.120', mac: '02:00:00:00:00:30', interface: 'vlan30' }] });
        const plan = await f.adapter.plan(remove('Guests'));
        expect(plan.wouldLockOut).toEqual([{ mac: '02-00-00-00-00-30', ip: '192.168.30.120', network: { id: 'vlan30' }, online: true }]);
        const e = await refused(f.adapter.apply(plan));
        expect(e.code).toBe('LOCKOUT');
        expect(e.message).toMatch(/cuts off 1 online device/);
        expect(f.writes).toEqual([]);
        await f.adapter.apply(plan, { allowLockout: true });
        expect(f.state.interfaces.some((i) => i.name === 'vlan30')).toBe(false);
    });

    it('an interface the FortiGate surely kept: its DHCP server is put back as it was', async () => {
        const f = await withGuests();
        const before = clone(f.state.servers);
        f.hooks.failWrite = (w) => (w.segments[1] === 'interface' ? new FortiGateError('refused (-23)') : undefined);
        await expect(run(f, remove('Guests'))).rejects.toThrow(/refused/);
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([
            ['DELETE', 'system.dhcp/server/3'],
            ['DELETE', 'system/interface/vlan30'],
            ['POST', 'system.dhcp/server'],
        ]);
        // Put back as read, its secret as FortiOS gave it (encrypted; FortiOS takes that back).
        expect(f.state.servers.map((s) => ({ ...s, 'ddns-key': undefined }))).toEqual(before.map((s) => ({ ...s, 'ddns-key': undefined })));
        expect(f.writes[2].body).toMatchObject({ id: 3, interface: 'vlan30', 'ddns-key': expect.stringMatching(/^ENC /) });
    });

    it('a server that can\'t be put back, or an answer lost halfway, is a CONFLICT', async () => {
        const f = await withGuests();
        f.hooks.failWrite = (w) => (w.segments[1] === 'interface' || w.method === 'POST' ? new FortiGateError('refused') : undefined);
        expect((await refused(run(f, remove('Guests')))).message).toMatch(/couldn't be put back/);
        const g = await withGuests();
        g.hooks.failWrite = (w) => (w.segments[1] === 'interface' ? lost() : undefined);
        const e = await refused(run(g, remove('Guests')));
        expect(e.code).toBe('CONFLICT');
        expect(e.message).toMatch(/its DHCP server is removed, and the network may or may not be/);
        const h = await withGuests();
        h.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? lost() : undefined);
        const e2 = await refused(run(h, remove('Guests')));
        expect(e2.code).toBe('CONFLICT');
        expect(e2.message).toMatch(/its DHCP server may or may not be removed; the network itself is still there/);
        expect(h.writes).toHaveLength(1);
        // Without a DHCP server, an interface removal without an answer says so.
        const k = fortigate();
        await run(k, create({ dhcp: { enabled: false } }));
        k.hooks.failWrite = () => lost();
        await expect(run(k, remove('Guests'))).rejects.toThrow(/may or may not be stored/);
    });

    it('a network still there after its removal, or another one changed, is a CONFLICT', async () => {
        const f = await withGuests();
        f.hooks.tamper = (w) => {
            if (w.segments[1] === 'interface') f.state.interfaces.push({ ...BODY, status: 'up' });
        };
        expect((await refused(run(f, remove('Guests')))).code).toBe('CONFLICT');
        const g = await withGuests();
        g.hooks.tamper = (w) => {
            if (w.segments[1] === 'interface') g.state.interfaces = g.state.interfaces.map((i) => (i.name === 'dmz' ? { ...i, alias: 'x' } : i));
        };
        expect((await refused(run(g, remove('Guests')))).code).toBe('CONFLICT');
    });
});

describe('FortiGate networks: update', () => {
    it('renames a network through its alias only', async () => {
        const f = fortigate();
        const plan = await f.adapter.plan(update('iot', { name: 'Things' }));
        expect(plan.steps).toEqual([{ action: 'update', object: 'fortigate.system/interface', name: 'iot', detail: "'Things', 192.168.20.1/24" }]);
        expect(plan.effects).toEqual(["Network 'iot' becomes 'Things', 192.168.20.1/24."]);
        const result = await f.adapter.apply(plan);
        expect(f.writes).toEqual([{ method: 'PUT', segments: ['system', 'interface', 'iot'], body: { alias: 'Things' } }]);
        expect(result.object).toMatchObject({ id: 'iot', name: 'Things', vlan: 20 });
    });

    it('renames even a network holding this server, and a port or switch', async () => {
        const f = fortigate({ serverHosts: ['192.168.1.20'] });
        await run(f, update('Home LAN', { name: 'Home' }));
        expect(f.writes[0].body).toEqual({ alias: 'Home' });
    });

    it('refuses a name taken, a VLAN change, nothing to change, and what has no setting', async () => {
        const f = fortigate();
        expect((await refused(f.adapter.plan(update('iot', { name: 'home lan' })))).code).toBe('EXISTS');
        const vlan = await refused(f.adapter.plan(update('iot', { vlan: 21 })));
        expect(vlan.code).toBe('UNSUPPORTED');
        expect(vlan.details.capability).toBe('networks.vlan');
        expect((await refused(f.adapter.plan(update('iot', { vlan: 20 })))).message).toMatch(/Nothing to change/);
        expect((await refused(f.adapter.plan(update('Home LAN', { name: 'Home LAN', gateway: '192.168.1.99/24' })))).message).toMatch(/Nothing to change/);
        for (const set of [{ purpose: 'guest' as const }, { isolated: true }, { ipv6: true }]) expect((await refused(f.adapter.plan(update('iot', set)))).code).toBe('UNSUPPORTED');
        await expect(f.adapter.plan(update('iot', { purpose: 'normal', isolated: false, ipv6: false, name: 'x' }))).resolves.toBeDefined();
        expect(f.writes).toEqual([]);
    });

    it('moves a VLAN network with its DHCP server', async () => {
        const f = await withGuests();
        const dhcp = { enabled: true, range: { from: '192.168.31.10', to: '192.168.31.20' } };
        const plan = await f.adapter.plan(update('Guests', { gateway: '192.168.31.1/24', dhcp }));
        expect(plan.steps).toEqual([
            { action: 'update', object: 'fortigate.system/interface', name: 'vlan30', detail: "'Guests', 192.168.31.1/24" },
            { action: 'update', object: 'fortigate.system.dhcp/server', name: 'vlan30', detail: 'DHCP server 3' },
        ]);
        expect(plan.effects).toEqual(["Network 'Guests' becomes 'Guests', 192.168.31.1/24, DHCP hands out 192.168.31.10-192.168.31.20.", 'Devices on it need a new address; the FortiGate answers on the new one at once.']);
        const result = await f.adapter.apply(plan);
        expect(f.writes).toEqual([
            { method: 'PUT', segments: ['system', 'interface', 'vlan30'], body: { ip: '192.168.31.1 255.255.255.0' } },
            { method: 'PUT', segments: ['system.dhcp', 'server', '3'], body: { 'default-gateway': '192.168.31.1', 'ip-range': [{ 'start-ip': '192.168.31.10', 'end-ip': '192.168.31.20' }] } },
        ]);
        expect(result.object).toMatchObject({ gateway: '192.168.31.1/24', dhcp: { enabled: true, range: { from: '192.168.31.10', to: '192.168.31.20' }, leaseMinutes: 10080 } });
    });

    it('a move needs the new DHCP range, unless its DHCP server is off', async () => {
        const f = await withGuests();
        expect((await refused(f.adapter.plan(update('Guests', { gateway: '192.168.31.1/24' })))).message).toMatch(/Give the DHCP range for 192\.168\.31\.1\/24 too/);
        await run(f, update('Guests', { dhcp: { enabled: false } }));
        f.writes.length = 0;
        await run(f, update('Guests', { gateway: '10.31.0.1/16' }));
        expect(f.writes[1]).toEqual({ method: 'PUT', segments: ['system.dhcp', 'server', '3'], body: { 'default-gateway': '10.31.0.1', netmask: '255.255.0.0' } });
        const g = await withGuests();
        await run(g, update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } }));
        expect(g.writes[1].body).toEqual({ status: 'disable', 'default-gateway': '192.168.31.1' });
        const h = fortigate();
        await run(h, create({ dhcp: { enabled: false } }));
        h.writes.length = 0;
        await run(h, update('Guests', { gateway: '192.168.31.1/24' }));
        expect(h.writes).toHaveLength(1);
    });

    it('never moves a port or switch, a network in use, onto a taken subnet, or one that may hold this server', async () => {
        const f = fortigate();
        expect((await refused(f.adapter.plan(update('Home LAN', { gateway: '192.168.2.1/24' })))).message).toMatch(/not a VLAN; change its address/);
        const iot = await refused(f.adapter.plan(update('iot', { gateway: '192.168.21.1/24', dhcp: { enabled: false } })));
        expect(iot.code).toBe('IN_USE');
        expect(iot.details.users).toEqual(["policy 5 'block IoT to LAN'"]);
        const g = await withGuests();
        expect((await refused(g.adapter.plan(update('Guests', { gateway: '192.168.1.1/24', dhcp: { enabled: false } })))).code).toBe('EXISTS');
        const h = await withGuests({ serverHosts: ['192.168.30.5'] });
        expect((await refused(h.adapter.plan(update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } })))).code).toBe('PROTECTED');
        const s = await withGuests();
        s.state.interfaces = s.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, secondaryip: [{ id: 1, ip: '10.30.0.1 255.255.255.0' }] } : i));
        expect((await refused(s.adapter.plan(update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } })))).message).toMatch(/secondary subnets/);
    });

    it('a network that may hold this server keeps its address even without DHCP', async () => {
        const f = fortigate({ serverHosts: ['192.168.30.5'] });
        await run(f, create({ dhcp: { enabled: false } }));
        expect((await refused(f.adapter.plan(update('Guests', { gateway: '192.168.31.1/24' })))).code).toBe('PROTECTED');
    });

    it('a VLAN network can take a subnet overlapping its own old one', async () => {
        const f = await withGuests();
        const result = await run(f, update('Guests', { gateway: '192.168.30.1/25', dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.120' } } }));
        expect((result.object as Network).gateway).toBe('192.168.30.1/25');
    });

    it('a move where several DHCP servers are is refused', async () => {
        const f = fortigate();
        await run(f, create({ dhcp: { enabled: false } }));
        f.state.servers.push({ id: 8, status: 'disable', interface: 'vlan30', 'ip-range': [] }, { id: 9, status: 'disable', interface: 'vlan30', 'ip-range': [] });
        expect((await refused(f.adapter.plan(update('Guests', { gateway: '192.168.31.1/24' })))).message).toMatch(/several DHCP servers \(8, 9\)/);
    });

    it('moving one with devices online needs allowLockout', async () => {
        const f = await withGuests({ arp: [...fx.arp, { ip: '192.168.30.120', mac: '02:00:00:00:00:30', interface: 'vlan30' }] });
        const plan = await f.adapter.plan(update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } }));
        expect(plan.wouldLockOut).toHaveLength(1);
        expect((await refused(f.adapter.apply(plan))).code).toBe('LOCKOUT');
        await f.adapter.apply(plan, { allowLockout: true });
    });

    it('switches DHCP off and on: the server stays, with its reservations', async () => {
        const f = await withGuests();
        const off = await run(f, update('Guests', { dhcp: { enabled: false } }));
        expect(f.writes).toEqual([{ method: 'PUT', segments: ['system.dhcp', 'server', '3'], body: { status: 'disable' } }]);
        expect((off.object as Network).dhcp).toEqual({ enabled: false, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 10080 });
        f.writes.length = 0;
        const on = await run(f, update('Guests', { dhcp: { enabled: true, range: { from: '192.168.30.100', to: '192.168.30.200' }, leaseMinutes: 120 } }));
        expect(f.writes[0].body).toEqual({ status: 'enable', 'lease-time': 7200 });
        expect((on.object as Network).dhcp?.leaseMinutes).toBe(120);
    });

    it('a network without a DHCP server gets one; DHCP off there is nothing to change', async () => {
        const f = fortigate();
        await run(f, create({ dhcp: { enabled: false } }));
        f.writes.length = 0;
        expect((await refused(f.adapter.plan(update('Guests', { dhcp: { enabled: false } })))).message).toMatch(/Nothing to change/);
        const result = await run(f, update('Guests', { dhcp: { enabled: true, range: { from: '192.168.30.5', to: '192.168.30.9' } } }));
        expect(f.writes).toEqual([{ method: 'POST', segments: ['system.dhcp', 'server'], body: { ...SERVER, 'ip-range': [{ 'start-ip': '192.168.30.5', 'end-ip': '192.168.30.9' }] } }]);
        expect((result.object as Network).dhcp?.enabled).toBe(true);
    });

    it('DNS: kept when not given, set when given, back to the default with an empty list', async () => {
        const f = fortigate();
        const range = { from: '192.168.20.10', to: '192.168.20.200' };
        await run(f, update('iot', { dhcp: { enabled: true, range } }));
        // The fixture's server lacks its gateway and mask: they are written too.
        expect(f.writes[0].body).toEqual({ status: 'enable', 'default-gateway': '192.168.20.1', netmask: '255.255.255.0' });
        expect((await f.adapter.listNetworks()).find((n) => n.id === 'iot')?.dhcp?.dns).toEqual(['1.1.1.1']);
        f.writes.length = 0;
        await run(f, update('iot', { dhcp: { enabled: true, range, dns: [] } }));
        expect(f.writes[0].body).toEqual({ 'dns-service': 'default' });
        expect((await f.adapter.listNetworks()).find((n) => n.id === 'iot')?.dhcp?.dns).toBeUndefined();
    });

    it('DNS given replaces every DNS server the FortiGate had, all four', async () => {
        const four = fx.dhcpServers.map((s) => (s.id === 2 ? { ...s, status: 'enable', 'dns-server1': '1.1.1.1', 'dns-server2': '2.2.2.2', 'dns-server3': '3.3.3.3', 'dns-server4': '4.4.4.4' } : s));
        const f = fortigate({ servers: four });
        expect((await f.adapter.listNetworks()).find((n) => n.id === 'iot')?.dhcp?.dns).toEqual(['1.1.1.1', '2.2.2.2', '3.3.3.3', '4.4.4.4']);
        const result = await run(f, update('iot', { dhcp: { enabled: true, range: { from: '192.168.20.10', to: '192.168.20.200' }, dns: ['9.9.9.9', '8.8.8.8'] } }));
        expect(f.writes[0].body).toMatchObject({ 'dns-server1': '9.9.9.9', 'dns-server2': '8.8.8.8', 'dns-server3': '0.0.0.0', 'dns-server4': '0.0.0.0' });
        expect((result.object as Network).dhcp?.dns).toEqual(['9.9.9.9', '8.8.8.8']);
    });

    it('never changes the DHCP of a network that may hold this server', async () => {
        const f = fortigate({ serverHosts: ['192.168.20.7'] });
        expect((await refused(f.adapter.plan(update('iot', { dhcp: { enabled: false } })))).code).toBe('PROTECTED');
        expect((await refused(fortigate({ serverHosts: [] }).adapter.plan(update('iot', { dhcp: { enabled: false } })))).code).toBe('PROTECTED');
    });

    it('refuses a DHCP change where several servers or ranges are', async () => {
        const twoServers = [...fx.dhcpServers, { id: 9, status: 'enable', interface: 'iot', 'ip-range': [] }];
        expect((await refused(fortigate({ servers: twoServers }).adapter.plan(update('iot', { dhcp: { enabled: false } })))).message).toMatch(/several DHCP servers \(2, 9\)/);
        const twoRanges = fx.dhcpServers.map((s) => (s.id === 2 ? { ...s, status: 'enable', 'ip-range': [...(s['ip-range'] as Raw[]), { id: 2, 'start-ip': '192.168.20.210', 'end-ip': '192.168.20.220' }] } : s));
        const f = fortigate({ servers: twoRanges });
        expect((await refused(f.adapter.plan(update('iot', { dhcp: { enabled: true, range: { from: '192.168.20.10', to: '192.168.20.20' } } })))).message).toMatch(/several ranges/);
        await run(f, update('iot', { dhcp: { enabled: false } }));
    });

    it('a DHCP change surely refused after the move puts the network back', async () => {
        const f = await withGuests();
        f.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? new FortiGateError('bad (-8)') : undefined);
        await expect(run(f, update('Guests', { name: 'G2', gateway: '192.168.31.1/24', dhcp: { enabled: false } }))).rejects.toThrow(/bad/);
        expect(f.writes[2]).toEqual({ method: 'PUT', segments: ['system', 'interface', 'vlan30'], body: { alias: 'Guests', ip: '192.168.30.1 255.255.255.0' } });
        expect(f.state.interfaces.find((i) => i.name === 'vlan30')).toMatchObject({ alias: 'Guests', ip: '192.168.30.1 255.255.255.0' });
    });

    it('a new DHCP server surely refused after the rename: the name goes back, no server, the refusal comes back', async () => {
        const f = fortigate();
        await run(f, create({ dhcp: { enabled: false } }));
        f.writes.length = 0;
        f.hooks.failWrite = (w) => (w.method === 'POST' ? new FortiGateError('bad (-8)') : undefined);
        await expect(run(f, update('Guests', { name: 'G2', dhcp: { enabled: true, range: { from: '192.168.30.5', to: '192.168.30.9' } } }))).rejects.toThrow(/^bad/);
        expect(f.writes.map((w) => [w.method, w.segments.join('/')])).toEqual([
            ['PUT', 'system/interface/vlan30'],
            ['POST', 'system.dhcp/server'],
            ['PUT', 'system/interface/vlan30'],
        ]);
        expect(f.state.interfaces.find((i) => i.name === 'vlan30')?.alias).toBe('Guests');
        expect(f.state.servers.some((s) => s.interface === 'vlan30')).toBe(false);
    });

    it('a DHCP-only change without an answer says it may or may not be stored', async () => {
        const f = fortigate();
        await run(f, create({ dhcp: { enabled: false } }));
        f.hooks.loseAnswer = () => lost();
        await expect(run(f, update('Guests', { dhcp: { enabled: true, range: { from: '192.168.30.5', to: '192.168.30.9' } } }))).rejects.toThrow(
            "The FortiGate stopped answering while the network's new DHCP server was being sent, so it may or may not be stored; check net_listNetworks before trying again."
        );
        const g = await withGuests();
        g.hooks.loseAnswer = () => lost();
        await expect(run(g, update('Guests', { dhcp: { enabled: false } }))).rejects.toThrow(/the network's DHCP change was being sent, so it may or may not be stored/);
    });

    it('a DHCP change lost or not put back, or the network change refused, says what happened', async () => {
        const f = await withGuests();
        f.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? lost() : undefined);
        expect((await refused(run(f, update('Guests', { name: 'G2', gateway: '192.168.31.1/24', dhcp: { enabled: false } })))).message).toBe(
            "Changing network 'Guests' stopped halfway: its new name and address are stored, and its DHCP change may or may not be; nothing is put back. Check net_listNetworks."
        );
        expect(f.writes).toHaveLength(2);
        const f2 = await withGuests();
        f2.hooks.failWrite = (w) => (w.segments[0] === 'system.dhcp' ? lost() : undefined);
        expect((await refused(run(f2, update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } })))).message).toMatch(/its new address is stored/);
        const g = await withGuests();
        g.hooks.failWrite = (w, n) => (n > 0 ? new FortiGateError('refused') : undefined);
        expect((await refused(run(g, update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } })))).message).toMatch(/couldn't be put back/);
        const h = await withGuests();
        h.hooks.failWrite = () => new FortiGateError('refused');
        await expect(run(h, update('Guests', { gateway: '192.168.31.1/24', dhcp: { enabled: false } }))).rejects.toThrow(/^refused$/);
        expect(h.writes).toHaveLength(1);
        const k = await withGuests();
        k.hooks.failWrite = () => new FortiGateError('refused');
        await expect(run(k, update('Guests', { dhcp: { enabled: false } }))).rejects.toThrow(/^refused$/);
        expect(k.writes).toHaveLength(1);
    });

    it('stored as something else is a CONFLICT', async () => {
        const f = await withGuests();
        f.hooks.tamper = () => {
            f.state.interfaces = f.state.interfaces.map((i) => (i.name === 'vlan30' ? { ...i, alias: 'Other' } : i));
        };
        expect((await refused(run(f, update('Guests', { name: 'G2' })))).code).toBe('CONFLICT');
        const g = await withGuests();
        g.hooks.tamper = () => {
            g.state.servers = g.state.servers.map((s) => (s.interface === 'vlan30' ? { ...s, 'lease-time': 600 } : s));
        };
        expect((await refused(run(g, update('Guests', { name: 'G2' })))).code).toBe('CONFLICT');
    });
});
