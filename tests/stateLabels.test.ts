import { describe, expect, it } from 'vitest';
import { DemoMailTransport } from '../src/gmail/demoTransport';
import {
  GmailStateStore,
  buildOverrideLabelName,
  buildSubFeedbackLabelName,
  decodePrefsFromLabelName,
  encodePrefsLabelName,
  encodeSourceKey,
  parseGmailLabelState,
} from '../src/gmail/stateLabels';

describe('Gmail label state encoding & store', () => {
  it('encodes arbitrary source IDs safely within Gmail 225-char and character rules', () => {
    const longId = `list:${'very-long-publication-subdomain-with,commas/slashes@example.org.'.repeat(6)}`;
    const encoded = encodeSourceKey(longId);

    expect(encoded).not.toContain(',');
    expect(encoded).not.toContain('/');
    expect(encoded).toMatch(/^[a-z0-9._-]+$/);

    const subLabel = buildSubFeedbackLabelName(encoded, 'up');
    const ruleLabel = buildOverrideLabelName(encoded, 'exclude');
    expect(subLabel.length).toBeLessThanOrEqual(225);
    expect(ruleLabel.length).toBeLessThanOrEqual(225);
  });

  it('prevents collisions when distinct sourceIds normalize to similar slugs', () => {
    const k1 = encodeSourceKey('from:news+ai@example.com');
    const k2 = encodeSourceKey('from:news_ai@example.com');
    expect(k1).not.toBe(k2);
  });

  it('round-trips reader preferences via label name', () => {
    const prefs = {
      blend: 70,
      archiveOnRead: true,
      alwaysLoadImages: false,
      windowDays: 14 as const,
    };
    const labelName = encodePrefsLabelName(prefs);
    expect(labelName).not.toContain(',');
    expect(decodePrefsFromLabelName(labelName)).toEqual(prefs);
  });

  it('persists subscription feedback, overrides, and prefs in Gmail labels via create + patch', async () => {
    const transport = new DemoMailTransport();
    const initialLabels = await transport.listLabels();
    const store = new GmailStateStore(transport, initialLabels);

    const key = encodeSourceKey('list:newpub.example.com');
    expect(store.getSubscriptionFeedback(key)).toBe('neutral');

    await store.setSubscriptionFeedback(key, 'up');
    expect(store.getSubscriptionFeedback(key)).toBe('up');

    // Updating from 'up' -> 'down' renames existing label in place rather than creating duplicates
    const countAfterCreate = (await transport.listLabels()).length;
    await store.setSubscriptionFeedback(key, 'down');
    const labelsAfterRename = await transport.listLabels();
    expect(labelsAfterRename.length).toBe(countAfterCreate);

    const reparsed = parseGmailLabelState(labelsAfterRename);
    expect(reparsed.subFeedbackByKey.get(key)?.feedback).toBe('down');

    // Overrides & preferences also persist across fresh store reload
    await store.setSubscriptionRule(key, 'exclude');
    await store.savePrefs({
      blend: 35,
      archiveOnRead: true,
      alwaysLoadImages: true,
      windowDays: 30,
    });

    const reloadedStore = new GmailStateStore(transport, await transport.listLabels());
    expect(reloadedStore.getSubscriptionRule(key)).toBe('exclude');
    expect(reloadedStore.getPrefs()).toEqual({
      blend: 35,
      archiveOnRead: true,
      alwaysLoadImages: true,
      windowDays: 30,
    });
  });
});
