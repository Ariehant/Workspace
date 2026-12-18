import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  addMapping,
  classify,
  externalAddress,
  parseDescription,
  parseSoap,
  parseSsdpResponse,
} from './upnp';

/** Recorded from a home router (a FRITZ!Box-like description, trimmed). */
const DESCRIPTION = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
 <device>
  <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
  <deviceList><device>
   <deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType>
   <serviceList>
    <service>
     <serviceType>urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1</serviceType>
     <controlURL>/igdupnp/control/WANCommonIFC1</controlURL>
    </service>
   </serviceList>
   <deviceList><device>
    <serviceList>
     <service>
      <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
      <serviceId>urn:upnp-org:serviceId:WANIPConn1</serviceId>
      <controlURL>/igdupnp/control/WANIPConn1</controlURL>
     </service>
    </serviceList>
   </device></deviceList>
  </device></deviceList>
 </device>
</root>`;

describe('UPnP', () => {
  it('reads SSDP answers and the device description', () => {
    expect(
      parseSsdpResponse(
        'HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nLOCATION: http://192.168.178.1:49000/igddesc.xml\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n',
      ),
    ).toBe('http://192.168.178.1:49000/igddesc.xml');
    expect(parseSsdpResponse('NOTIFY * HTTP/1.1\r\nLOCATION: http://x/\r\n\r\n')).toBeNull();
    expect(parseDescription(DESCRIPTION, 'http://192.168.178.1:49000/igddesc.xml')).toEqual({
      service: 'urn:schemas-upnp-org:service:WANIPConnection:1',
      controlUrl: 'http://192.168.178.1:49000/igdupnp/control/WANIPConn1',
    });
    expect(parseDescription('<root/>', 'http://x/')).toBeNull();
  });

  it('tells which outside addresses can be reached', () => {
    expect(classify('203.0.113.7')).toBe('public');
    expect(classify('100.72.1.9')).toBe('cgnat');
    expect(classify('192.168.1.20')).toBe('private');
    expect(classify('10.1.2.3')).toBe('private');
    expect(classify('172.20.0.1')).toBe('private');
    expect(classify('172.32.0.1')).toBe('public');
    expect(classify('')).toBe('invalid');
  });

  it('reads SOAP answers and faults', () => {
    expect(
      parseSoap(
        '<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>',
        'NewExternalIPAddress',
      ),
    ).toEqual({ value: '203.0.113.7', fault: null });
    expect(
      parseSoap(
        '<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>718</errorCode><errorDescription>ConflictInMappingEntry</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>',
        'x',
      ).fault,
    ).toBe('ConflictInMappingEntry');
  });

  it('asks a router for its address and a mapping', async () => {
    const calls: { action: string; body: string }[] = [];
    const router = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const action = String(req.headers.soapaction).split('#')[1]!.replace('"', '');
        calls.push({ action, body });
        res.end(
          action === 'GetExternalIPAddress'
            ? '<s:Envelope><s:Body><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></s:Body></s:Envelope>'
            : '<s:Envelope><s:Body><u:AddPortMappingResponse/></s:Body></s:Envelope>',
        );
      });
    });
    await new Promise<void>((r) => router.listen(0, '127.0.0.1', r));
    const gateway = {
      controlUrl: `http://127.0.0.1:${(router.address() as AddressInfo).port}/ctl`,
      service: 'urn:schemas-upnp-org:service:WANIPConnection:1',
      localAddress: '192.168.1.20',
    };
    try {
      expect(await externalAddress(gateway)).toBe('203.0.113.7');
      expect(await addMapping(gateway, 2222, 2222)).toBeNull();
      const add = calls.find((c) => c.action === 'AddPortMapping')!;
      expect(add.body).toContain('<NewInternalClient>192.168.1.20</NewInternalClient>');
      expect(add.body).toContain('<NewExternalPort>2222</NewExternalPort>');
      expect(add.body).toContain('<NewProtocol>TCP</NewProtocol>');
    } finally {
      await new Promise((r) => router.close(r));
    }
  });
});
