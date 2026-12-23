// Issue #800. Steps that Mirth's editor makes by dragging a field onto the outbound template: one field to one field,
// with a default and replacements, and no script. After import each one failed the message until someone rewrote it.

import { expect } from '@playwright/test';
import { channelExport, tcpListener, tcpSender } from './support/mirth-xml.js';
import { MllpSink, sendMllp } from './support/net.js';
import { scenario, mirthId } from './support/scenario.js';

const PORT = 16632;
const EHR_PORT = 16686;

const oru = (id: string, ...more: string[]): string => [
  `MSH|^~\\&|LAB|SITE32|HUB|V|20261223120000||ORU^R01|${id}|P|2.5`, ...more,
].join('\r');

const TEMPLATE = ['MSH|^~\\&|HUB|SITE32|EHR|MAIN|||ORU^R01||P|2.3', 'PID|1||||', 'OBX|1|NM|'].join('\r');

scenario('S32 Message Builder steps fill an HL7 template, and a message they cannot fill is not sent', async (api) => {
  const ehr = new MllpSink(EHR_PORT);
  await ehr.listen();
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(32),
      name: 'S32 Result Builder',
      source: { name: 'sourceConnector', ...tcpListener(PORT), inbound: 'HL7V2' },
      destinations: [{
        name: 'EHR',
        ...tcpSender('127.0.0.1', String(EHR_PORT)),
        inbound: 'HL7V2', outbound: 'HL7V2',
        outboundTemplate: TEMPLATE,
        steps: [
          { name: 'Control id', segment: "tmp['MSH']['MSH.10']['MSH.10.1']", mapping: "msg['MSH']['MSH.10']['MSH.10.1'].toString()" },
          { name: 'MRN', segment: "tmp['PID']['PID.3']['PID.3.1']", mapping: "msg['PID']['PID.3']['PID.3.1'].toString()", replacements: [["'-'", "''"]] },
          { name: 'Name', segment: "tmp['PID']['PID.5']['PID.5.1']", mapping: "msg['PID']['PID.5']['PID.5.1'].toString() + ', ' + msg['PID']['PID.5']['PID.5.2'].toString()" },
          { name: 'Sex', segment: "tmp['PID']['PID.8']['PID.8.1']", mapping: "msg['PID']['PID.8']['PID.8.1'].toString()", defaultValue: "'U'" },
          { name: 'Second result', segment: "tmp['OBX']['OBX.5']['OBX.5.1']", mapping: "msg['OBX'][1]['OBX.5']['OBX.5.1'].toString()", defaultValue: "'none'" },
        ],
      }],
    }), ['S32 Result Builder']);

    // It has no second OBX, which fails the message in Mirth too: the default is for a field that is empty.
    await sendMllp(PORT, oru('S32A', 'PID|1||1^^^MRN||ROE^SAM', 'OBX|1|NM|HGB||13.5'));
    expect(await sendMllp(PORT, oru('S32B', 'PID|1||123-45-6^^^MRN||DOE^JANE', 'OBX|1|NM|HGB||13.5', 'OBX|2|NM|WBC||4.1'))).toContain('MSA|AA|S32B');

    await expect.poll(() => ehr.received.length).toBe(1);
    expect(ehr.received[0]!.replace(/\r$/, '').split('\r')).toEqual([
      'MSH|^~\\&|HUB|SITE32|EHR|MAIN|||ORU^R01|S32B|P|2.3', 'PID|1||123456||DOE, JANE|||U', 'OBX|1|NM|||4.1',
    ]);
  } finally {
    await ehr.close();
  }
});
