// Issue #800. Mirth's editor writes each mapping as its own expression when a field is dragged into a
// Mapper step, so a channel of such steps holds no script that anyone wrote or could be asked to rewrite.

import { expect } from '@playwright/test';
import { channelExport, tcpListener, httpSender } from './support/mirth-xml.js';
import { HttpSink, sendMllp } from './support/net.js';
import { scenario, mirthId } from './support/scenario.js';

const PORT = 16630;
const API_PORT = 16680;

const oru = (control: string, pid: string): string => [
  `MSH|^~\\&|LAB|SITE30|HUB|V|20261223120000||ORU^R01|${control}|P|2.5`,
  pid,
  'OBR|1|ACC-030||718-7^Hemoglobin',
  'OBX|1|NM|WBC||4.1',
  'OBX|2|NM|HGB||13.5',
].join('\r');

scenario('S30 Mapper steps fill the values an HTTP Sender sends, with no script rewritten', async (api) => {
  const sink = new HttpSink(API_PORT);
  await sink.listen();
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(30),
      name: 'S30 Result Mapper',
      source: {
        name: 'sourceConnector',
        ...tcpListener(PORT),
        inbound: 'HL7V2',
        steps: [
          { name: 'mrn', variable: 'mrn', mapping: "msg['PID']['PID.3']['PID.3.1'].toString()", replacements: [["'-'", "''"]] },
          { name: 'name', variable: 'name', mapping: "msg['PID']['PID.5']['PID.5.1'].toString() + ', ' + msg['PID']['PID.5']['PID.5.2'].toString()" },
          { name: 'sex', variable: 'sex', mapping: "msg['PID']['PID.8']['PID.8.1'].toString()", defaultValue: "'U'" },
          { name: 'hgb', variable: 'hgb', mapping: "msg['OBX'][1]['OBX.5']['OBX.5.1'].toString()" },
        ],
      },
      destinations: [{
        name: 'Portal',
        ...httpSender(`http://127.0.0.1:${String(API_PORT)}/patients/\${mrn}`, undefined, {
          content: '{"name":"${name}","sex":"${sex}","hgb":"${hgb}","site":"${site}"}',
        }),
        steps: [{ name: 'site', variable: 'site', mapping: "msg['MSH']['MSH.4']['MSH.4.1'].toString()", scope: 'CONNECTOR' }],
      }],
    }), ['S30 Result Mapper']);

    expect(await sendMllp(PORT, oru('S30A', 'PID|1||123-45-6^^^MRN||DOE^JANE||19800102|F'))).toContain('MSA|AA|S30A');
    expect(await sendMllp(PORT, oru('S30B', 'PID|1||777^^^MRN||ROE^SAM'))).toContain('MSA|AA|S30B');

    await expect.poll(() => sink.requests.length).toBe(2);
    expect(sink.requests.map(({ url, body }) => ({ url, ...(JSON.parse(body) as Record<string, string>) }))).toEqual([
      { url: '/patients/123456', name: 'DOE, JANE', sex: 'F', hgb: '13.5', site: 'SITE30' },
      { url: '/patients/777', name: 'ROE, SAM', sex: 'U', hgb: '13.5', site: 'SITE30' },
    ]);
  } finally {
    await sink.close();
  }
});
