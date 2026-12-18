/**
 * UPnP port mapping on the home router (teammates over SSH, reaching this computer directly):
 * find the router's Internet Gateway Device by SSDP, then ask it over SOAP to forward a port
 * to this computer, and for its outside address. No new dependency.
 *
 * Not every router has UPnP on, and an outside address that is private or in the carrier-grade
 * NAT range (100.64.0.0/10) can't be reached from the internet even with a mapping: `classify`
 * says so, and the UI offers a manual port forward or a VPS relay instead.
 */
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const SERVICES = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const SEARCH_TARGETS = ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', ...SERVICES];

export interface Gateway {
  /** The control URL of its WAN connection service. */
  controlUrl: string;
  service: string;
  /** This computer's address on the router's network (where mappings point). */
  localAddress: string;
}

export type AddressKind = 'public' | 'private' | 'cgnat' | 'invalid';

/** What kind of address the router has outside: only a public one is reachable. */
export function classify(address: string): AddressKind {
  if (!isIPv4(address)) return 'invalid';
  const [a, b] = address.split('.').map(Number) as [number, number, number, number];
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a >= 224
  ) {
    return 'private';
  }
  return 'public';
}

/** The `LOCATION` of each SSDP answer. */
export function parseSsdpResponse(text: string): string | null {
  if (!/^HTTP\/1\.[01] 200/i.test(text)) return null;
  const match = /^location:\s*(\S+)\s*$/im.exec(text);
  return match?.[1] ?? null;
}

/** The WAN connection service in a device description: its type and absolute control URL. */
export function parseDescription(
  xml: string,
  location: string,
): { service: string; controlUrl: string } | null {
  const base = /<URLBase>\s*([^<]+?)\s*<\/URLBase>/i.exec(xml)?.[1] ?? location;
  for (const block of xml.match(/<service>[\s\S]*?<\/service>/gi) ?? []) {
    const type = /<serviceType>\s*([^<]+?)\s*<\/serviceType>/i.exec(block)?.[1];
    const control = /<controlURL>\s*([^<]+?)\s*<\/controlURL>/i.exec(block)?.[1];
    if (type && control && SERVICES.includes(type)) {
      try {
        return { service: type, controlUrl: new URL(control, base).toString() };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** A SOAP answer's value (`NewExternalIPAddress`, say), or its fault. */
export function parseSoap(
  xml: string,
  field: string,
): { value: string | null; fault: string | null } {
  const fault =
    /<errorDescription>\s*([^<]*?)\s*<\/errorDescription>/i.exec(xml)?.[1] ??
    (/<(?:\w+:)?Fault>/i.test(xml) ? 'The router refused it.' : null);
  const value = new RegExp(`<${field}>\\s*([^<]*?)\\s*</${field}>`, 'i').exec(xml)?.[1] ?? null;
  return { value, fault };
}

const escapeXml = (s: string) => s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Find the router (3 s at most); null when nothing answers. */
export async function discover(timeoutMs = 3_000): Promise<Gateway | null> {
  const locations = await new Promise<string[]>((resolve) => {
    const found = new Set<string>();
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const done = () => {
      clearTimeout(timer);
      socket.close();
      resolve([...found]);
    };
    const timer = setTimeout(done, timeoutMs);
    socket.on('error', done);
    socket.on('message', (message) => {
      const location = parseSsdpResponse(message.toString());
      if (location) found.add(location);
    });
    socket.bind(0, () => {
      for (const target of SEARCH_TARGETS) {
        const search = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\n' +
            `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}\r\n` +
            'MAN: "ssdp:discover"\r\n' +
            'MX: 2\r\n' +
            `ST: ${target}\r\n\r\n`,
        );
        socket.send(search, SSDP_PORT, SSDP_ADDRESS);
      }
    });
  });
  for (const location of locations) {
    try {
      const response = await fetch(location, { signal: AbortSignal.timeout(3_000) });
      const found = parseDescription(await response.text(), location);
      if (!found) continue;
      const localAddress = await localAddressFor(new URL(location).hostname);
      if (localAddress) return { ...found, localAddress };
    } catch {
      // The next one.
    }
  }
  return null;
}

/** This computer's address on the way to `host` (no packet is sent). */
function localAddressFor(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    socket.on('error', () => {
      socket.close();
      resolve(null);
    });
    socket.connect(SSDP_PORT, host, () => {
      const { address } = socket.address();
      socket.close();
      resolve(address);
    });
  });
}

async function soap(gateway: Gateway, action: string, args: Record<string, string | number>) {
  const body =
    '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${gateway.service}">` +
    Object.entries(args)
      .map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`)
      .join('') +
    `</u:${action}></s:Body></s:Envelope>`;
  const response = await fetch(gateway.controlUrl, {
    method: 'POST',
    headers: {
      'content-type': 'text/xml; charset="utf-8"',
      soapaction: `"${gateway.service}#${action}"`,
    },
    body,
    signal: AbortSignal.timeout(5_000),
  });
  return response.text();
}

/** The router's outside address. */
export async function externalAddress(gateway: Gateway): Promise<string | null> {
  const { value } = parseSoap(
    await soap(gateway, 'GetExternalIPAddress', {}),
    'NewExternalIPAddress',
  );
  return value || null;
}

/** Forward `externalPort` (TCP) to this computer's `internalPort`, for `leaseSeconds`. */
export async function addMapping(
  gateway: Gateway,
  externalPort: number,
  internalPort: number,
  leaseSeconds = 3600,
): Promise<string | null> {
  const xml = await soap(gateway, 'AddPortMapping', {
    NewRemoteHost: '',
    NewExternalPort: externalPort,
    NewProtocol: 'TCP',
    NewInternalPort: internalPort,
    NewInternalClient: gateway.localAddress,
    NewEnabled: 1,
    NewPortMappingDescription: 'Workspace (teammates over SSH)',
    NewLeaseDuration: leaseSeconds,
  });
  return parseSoap(xml, 'none').fault;
}

export async function removeMapping(gateway: Gateway, externalPort: number): Promise<void> {
  await soap(gateway, 'DeletePortMapping', {
    NewRemoteHost: '',
    NewExternalPort: externalPort,
    NewProtocol: 'TCP',
  }).catch(() => {});
}
