// Issue #800. What Mirth's editor makes of a field dragged from a repeating segment: the step or rule goes into an
// Iterator over the segment. After import a channel with one did not deploy until someone wrote the loop.

import { expect } from '@playwright/test';
import { channelExport, tcpListener, tcpSender } from './support/mirth-xml.js';
import { MllpSink, sendMllp } from './support/net.js';
import { scenario, mirthId } from './support/scenario.js';

const PORT = 16633;
const EHR_PORT = 16687;

const oru = (id: string, ...results: string[]): string => [
  `MSH|^~\\&|LAB|SITE33|HUB|V|20261223120000||ORU^R01|${id}|P|2.5`, 'PID|1||123^^^MRN~99^^^SSN||DOE^JANE', ...results,
].join('\r');

scenario('S33 Iterators build a result for each OBX, and pass on only a message with a final one', async (api) => {
  const ehr = new MllpSink(EHR_PORT);
  await ehr.listen();
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(33),
      name: 'S33 Result Loop',
      source: {
        name: 'sourceConnector', ...tcpListener(PORT), inbound: 'HL7V2',
        rules: [{
          name: 'Has a final result', target: "msg['OBX']", indexVariable: 'i', intersectIterations: false,
          children: [
            { name: 'Is final', field: "msg['OBX'][i]['OBX.11']['OBX.11.1'].toString()", condition: 'EQUALS', values: ["'F'", "'C'"] },
            { name: 'Has a value', field: "msg['OBX'][i]['OBX.5']['OBX.5.1'].toString()", condition: 'EXISTS', values: [] },
          ],
        }],
      },
      destinations: [{
        name: 'EHR',
        ...tcpSender('127.0.0.1', String(EHR_PORT)),
        inbound: 'HL7V2', outbound: 'HL7V2',
        outboundTemplate: ['MSH|^~\\&|HUB|SITE33|EHR|MAIN|||ORU^R01||P|2.3', 'PID|1|'].join('\r'),
        steps: [
          { name: 'Control id', segment: "tmp['MSH']['MSH.10']['MSH.10.1']", mapping: "msg['MSH']['MSH.10']['MSH.10.1'].toString()" },
          {
            name: 'Each identifier', target: "msg['PID']['PID.3']", indexVariable: 'j',
            children: [{ name: 'Identifier', segment: "tmp['PID']['PID.3'][j]['PID.3.1']", mapping: "msg['PID']['PID.3'][j]['PID.3.1'].toString()" }],
          },
          {
            name: 'Each result', target: "msg['OBX']", indexVariable: 'i',
            children: [
              { name: 'Codes', variable: 'codes', mapping: "msg['OBX'][i]['OBX.3']['OBX.3.1'].toString()" },
              { name: 'Set id', segment: "tmp['OBX'][i]['OBX.1']['OBX.1.1']", mapping: 'i + 1' },
              { name: 'Code', segment: "tmp['OBX'][i]['OBX.3']['OBX.3.1']", mapping: "msg['OBX'][i]['OBX.3']['OBX.3.1'].toString()" },
              { name: 'Value', segment: "tmp['OBX'][i]['OBX.5']['OBX.5.1']", mapping: "msg['OBX'][i]['OBX.5']['OBX.5.1'].toString()", defaultValue: "'pending'" },
            ],
          },
          { name: 'How many', script: "tmp.set('PID.18.1', $('codes').join('+'));" },
        ],
      }],
    }), ['S33 Result Loop']);

    await sendMllp(PORT, oru('S33A', 'OBX|1|NM|HGB||13.5||||||P', 'OBX|2|NM|WBC||||||||F'));
    await sendMllp(PORT, oru('S33B', 'OBX|1|NM|HGB||13.5||||||F', 'OBX|2|NM|WBC||||||||P', 'OBX|3|NM|PLT||250||||||C'));

    await expect.poll(() => ehr.received.length).toBe(1);
    expect(ehr.received[0]!.replace(/\r$/, '').split('\r')).toEqual([
      'MSH|^~\\&|HUB|SITE33|EHR|MAIN|||ORU^R01|S33B|P|2.3', 'PID|1||123~99|||||||||||||||HGB+WBC+PLT',
      'OBX|1||HGB||13.5', 'OBX|2||WBC||pending', 'OBX|3||PLT||250',
    ]);
  } finally {
    await ehr.close();
  }
});
