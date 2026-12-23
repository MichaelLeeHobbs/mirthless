// Issue #819. The scripts of this channel are as Mirth has them: E4X, for each, Java maps and DateUtil. The other
// scenarios have theirs in GalvaniGraph's API, as an operator writes them.

import { expect } from '@playwright/test';
import { API_BASE } from './support/api.js';
import { channelExport, httpSender, tcpListener, tcpSender } from './support/mirth-xml.js';
import { HttpSink, MllpSink, sendMllp } from './support/net.js';
import { mirthId, scenario } from './support/scenario.js';

const PORT = 16633;
const EHR_PORT = 16688;
const API_PORT = 16689;
const NAME = 'S33 Result Router';

const message = (trigger: string, control: string): string => [
  `MSH|^~\\&|LAB|SITE33|HUB|V|20261223120000||ORU^${trigger}|${control}|P|2.5`,
  'ZBD|INTERNAL|7',
  'PID|1||9933^^^MRN||doe^JANE||19800102|F',
  'OBR|1|ACC-033||CBC',
  'OBX|1|NM|WBC||15.1|10*3/uL||H',
  'OBX|2|NM|HGB||13.5|g/dL||N',
  'OBX|3|NM|PLT||610|10*3/uL||H',
].join('\r');

const DEMOGRAPHICS = `var pid = msg['PID'];
channelMap.put('mrn', pid['PID.3']['PID.3.1'].toString());
channelMap.put('born', DateUtil.convertDate('yyyyMMdd', 'MM/dd/yyyy', pid['PID.7']['PID.7.1'].toString()));
pid['PID.5']['PID.5.1'] = pid['PID.5']['PID.5.1'].toString().toUpperCase();
delete msg['ZBD'];`;

const RESULTS = `high = 0;
for each (obx in msg['OBX']) {
	if (obx['OBX.8']['OBX.8.1'].toString() == 'H') {
		high++;
		obx['OBX.5']['OBX.5.1'] = '*' + obx['OBX.5']['OBX.5.1'].toString();
	}
}
channelMap.put('high', String(high));`;

scenario('S33 Scripts as Mirth has them run once their drafts are accepted, and not before', async (api) => {
  const ehr = new MllpSink(EHR_PORT);
  const portal = new HttpSink(API_PORT);
  await ehr.listen();
  await portal.listen();
  try {
    const { convertResult } = await api.importMirth(channelExport({
      id: mirthId(33),
      name: NAME,
      source: {
        name: 'sourceConnector', ...tcpListener(PORT), inbound: 'HL7V2',
        rules: [{ name: 'Results only', script: "return msg['MSH']['MSH.9']['MSH.9.2'].toString() == 'R01' && msg['PID']['PID.3']['PID.3.1'].toString() != '';" }],
        steps: [{ name: 'Demographics', script: DEMOGRAPHICS }, { name: 'Results', script: RESULTS }],
      },
      destinations: [
        { name: 'EHR', ...tcpSender('127.0.0.1', String(EHR_PORT)) },
        { name: 'Portal', ...httpSender(`http://127.0.0.1:${String(API_PORT)}/results`, undefined, { content: '${mrn}|${born}|${high}' }) },
      ],
    }));
    const id = await api.channelId(NAME);
    const drafts = convertResult.warnings.filter((warning) => warning.includes('as drafts'));
    expect(drafts).toEqual([expect.stringContaining('3 scripts converted from Mirth')]);
    expect(drafts[0], 'every piece is converted').not.toContain('to write');

    const enable = await api.ctx.patch(`${API_BASE}/channels/${id}/enabled`, { data: { enabled: true } });
    expect(enable.status(), 'a channel with drafts must not be enabled').toBe(400);
    expect(await enable.text()).toContain('which nobody has accepted');

    await api.acceptDrafts(id, convertResult.holds[id] ?? []);
    await api.deployAndStart(id);

    expect(await sendMllp(PORT, message('R01', 'S33A'))).toContain('MSA|AA|S33A');
    expect(await sendMllp(PORT, message('A08', 'S33B'))).toContain('S33B');
    expect(await sendMllp(PORT, message('R01', 'S33C'))).toContain('MSA|AA|S33C');

    await expect.poll(() => [ehr.received.length, portal.requests.length]).toEqual([2, 2]);
    expect(ehr.received.map((text) => text.replace(/\r$/, '').split('\r'))).toEqual(['S33A', 'S33C'].map((control) => [
      `MSH|^~\\&|LAB|SITE33|HUB|V|20261223120000||ORU^R01|${control}|P|2.5`,
      'PID|1||9933^^^MRN||DOE^JANE||19800102|F',
      'OBR|1|ACC-033||CBC',
      'OBX|1|NM|WBC||*15.1|10*3/uL||H',
      'OBX|2|NM|HGB||13.5|g/dL||N',
      'OBX|3|NM|PLT||*610|10*3/uL||H',
    ]));
    expect(portal.requests.map(({ body }) => body)).toEqual(['9933|01/02/1980|2', '9933|01/02/1980|2']);
  } finally {
    await ehr.close();
    await portal.close();
  }
});
