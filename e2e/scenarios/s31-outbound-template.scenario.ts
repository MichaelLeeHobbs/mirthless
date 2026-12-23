// Issue #801. A Mirth channel that builds another message keeps its layout in the transformer's outbound template,
// and its steps only fill it. Without the template, the partner got the message as it came in.

import { expect } from '@playwright/test';
import { channelExport, tcpListener, tcpSender, httpSender } from './support/mirth-xml.js';
import { HttpSink, MllpSink, sendMllp } from './support/net.js';
import { scenario, mirthId } from './support/scenario.js';

const PORT = 16631;
const EHR_PORT = 16684;
const API_PORT = 16685;

const ORU = [
  'MSH|^~\\&|LAB|SITE31|HUB|V|20261223120000||ORU^R01|S31A|P|2.5',
  'PID|1||9931^^^MRN||DOE^JANE||19800102|F',
  'OBR|1|ACC-031||718-7^Hemoglobin',
  'OBX|1|NM|HGB||13.5',
].join('\r');

const ADT = ['MSH|^~\\&|HUB|SITE31|EHR|MAIN|||ADT^A08||P|2.3', 'EVN|A08', 'PID|1||||'].join('\r');

scenario('S31 Outbound templates make the messages an HL7 partner and a JSON API get', async (api) => {
  const ehr = new MllpSink(EHR_PORT);
  const portal = new HttpSink(API_PORT);
  await ehr.listen();
  await portal.listen();
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(31),
      name: 'S31 Result Builder',
      source: { name: 'sourceConnector', ...tcpListener(PORT), inbound: 'HL7V2' },
      destinations: [{
        name: 'EHR',
        ...tcpSender('127.0.0.1', String(EHR_PORT)),
        inbound: 'HL7V2', outbound: 'HL7V2',
        outboundTemplate: ADT,
        steps: [{ name: 'Fill', script: "tmp.set('MSH.10', msg.get('MSH.10'));\ntmp.set('PID.3', msg.getRaw('PID.3'));\ntmp.set('PID.5', msg.getRaw('PID.5'));" }],
      }, {
        name: 'Portal',
        ...httpSender(`http://127.0.0.1:${String(API_PORT)}/results`, undefined, { content: '${message.encodedData}' }),
        inbound: 'HL7V2', outbound: 'JSON',
        outboundTemplate: '{"mrn":"","hgb":"","source":"HUB"}',
        steps: [{ name: 'Fill', script: "tmp.mrn = msg.get('PID.3.1');\ntmp.hgb = msg.get('OBX.5');" }],
      }],
    }), ['S31 Result Builder']);

    expect(await sendMllp(PORT, ORU)).toContain('MSA|AA|S31A');

    await expect.poll(() => [ehr.received.length, portal.requests.length]).toEqual([1, 1]);
    expect(ehr.received[0]!.replace(/\r$/, '').split('\r')).toEqual([
      'MSH|^~\\&|HUB|SITE31|EHR|MAIN|||ADT^A08|S31A|P|2.3', 'EVN|A08', 'PID|1||9931^^^MRN||DOE^JANE',
    ]);
    expect(JSON.parse(portal.requests[0]!.body)).toEqual({ mrn: '9931', hgb: '13.5', source: 'HUB' });
  } finally {
    await ehr.close();
    await portal.close();
  }
});
