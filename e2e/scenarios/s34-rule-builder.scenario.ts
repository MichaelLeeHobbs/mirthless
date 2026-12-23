// Issue #832. The rule that Mirth's editor makes of a field dragged into a filter, on a segment other than MSH. After
// import it was Mirth's own JavaScript, so every message failed until someone rewrote it.

import { expect } from '@playwright/test';
import { channelExport, tcpListener, tcpSender } from './support/mirth-xml.js';
import { MllpSink, sendMllp } from './support/net.js';
import { scenario, mirthId } from './support/scenario.js';

const PORT = 16636;
const EHR_PORT = 16688;
const GLUCOSE_PORT = 16689;

const oru = (id: string, patientClass: string, ...results: string[]): string => [
  `MSH|^~\\&|LAB|SITE34|HUB|V|20261223120000||ORU^R01|${id}|P|2.5`, 'PID|1||123^^^MRN||DOE^JANE', `PV1|1|${patientClass}`, ...results,
].join('\r');
const received = (sink: MllpSink): readonly (string | undefined)[] => sink.received.map((message) => message.split('|')[9]);

const CODE = "msg['OBX']['OBX.3']['OBX.3.1'].toString()";
const GLU = 'OBX|1|NM|GLU^Glucose||105||||||F';
const WBC = 'OBX|2|NM|WBC^Leukocytes||7||||||F';

scenario('S34 Rule Builder rules on PV1 and OBX pass on the messages that they did in Mirth', async (api) => {
  const [ehr, glucose] = [new MllpSink(EHR_PORT), new MllpSink(GLUCOSE_PORT)];
  await Promise.all([ehr.listen(), glucose.listen()]);
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(34),
      name: 'S34 Inpatient Results',
      source: {
        name: 'sourceConnector', ...tcpListener(PORT), inbound: 'HL7V2',
        rules: [
          { name: 'Inpatient or emergency', field: "msg['PV1']['PV1.2']['PV1.2.1'].toString()", condition: 'EQUALS', values: ["'I'", "'E'"] },
          { name: 'Has results', operator: 'AND', field: CODE, condition: 'EXISTS', values: [] },
        ],
      },
      destinations: [
        { name: 'EHR', ...tcpSender('127.0.0.1', String(EHR_PORT)), inbound: 'HL7V2', rules: [{ name: 'Any glucose', field: CODE, condition: 'CONTAINS', values: ["'GLU'"] }] },
        // Mirth compares all the codes of a message as one text, so this one is for a message with one result.
        { name: 'Glucose only', ...tcpSender('127.0.0.1', String(GLUCOSE_PORT)), inbound: 'HL7V2', rules: [{ name: 'Is glucose', field: CODE, condition: 'EQUALS', values: ["'GLU'"] }] },
      ],
    }), ['S34 Inpatient Results']);

    await sendMllp(PORT, oru('S34A', 'O', GLU));
    await sendMllp(PORT, oru('S34B', 'I'));
    await sendMllp(PORT, oru('S34C', 'I', WBC));
    await sendMllp(PORT, oru('S34D', 'E', WBC, GLU));
    await sendMllp(PORT, oru('S34E', 'I', GLU));

    await expect.poll(() => received(ehr)).toEqual(['S34D', 'S34E']);
    await expect.poll(() => received(glucose)).toEqual(['S34E']);
  } finally {
    await Promise.all([ehr.close(), glucose.close()]);
  }
});
