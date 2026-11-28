import { describe, expect, it } from 'vitest';
import { GmailApiError } from '../src/gmail/client';
import { DemoMailTransport } from '../src/gmail/demoTransport';
import { MailboxEngine } from '../src/gmail/mailboxEngine';
import { RawGmailMessage } from '../src/types';

/** Demo inbox whose metadata fetch fails for chosen message ids. */
class FlakyTransport extends DemoMailTransport {
  failIds = new Set<string>();
  failAll = false;

  async getMessageMetadata(id: string): Promise<RawGmailMessage> {
    if (this.failAll || this.failIds.has(id)) {
      throw new GmailApiError(`Gmail API GET /messages/${id} failed (404)`, 404);
    }
    return super.getMessageMetadata(id);
  }
}

const ids = (engine: MailboxEngine) => engine.getAllMessages().map((m) => m.id);

describe('MailboxEngine tolerates individual message fetch failures', () => {
  it('loads the rest of the inbox when one message 404s, and retries it on refresh', async () => {
    const transport = new FlakyTransport();
    const allIds = (await transport.listRecentMessages(21)).map((s) => s.id);
    const victim = allIds[0];
    transport.failIds.add(victim);

    const engine = new MailboxEngine(transport);
    await engine.loadInitial();

    expect(ids(engine)).not.toContain(victim);
    expect(ids(engine)).toHaveLength(allIds.length - 1);
    expect(engine.getSkippedMessageCount()).toBe(1);

    transport.failIds.clear();
    await engine.refresh();

    expect(ids(engine)).toContain(victim);
    expect(engine.getSkippedMessageCount()).toBe(0);
  });

  it('still fails the initial load when no message at all can be fetched', async () => {
    const transport = new FlakyTransport();
    transport.failAll = true;
    const engine = new MailboxEngine(transport);

    await expect(engine.loadInitial()).rejects.toBeInstanceOf(GmailApiError);
  });

  it('refresh reports failure when every new message fails, but keeps cached messages', async () => {
    const transport = new FlakyTransport();
    const allIds = (await transport.listRecentMessages(21)).map((s) => s.id);
    const victim = allIds[1];
    transport.failIds.add(victim);

    const engine = new MailboxEngine(transport);
    await engine.loadInitial();
    const loadedBefore = ids(engine);

    await expect(engine.refresh()).rejects.toBeInstanceOf(GmailApiError);
    expect(ids(engine).sort()).toEqual(loadedBefore.sort());
  });
});
