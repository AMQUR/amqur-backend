import request from 'supertest';
import { createE2eApp, E2eCtx, unwrap } from '../helpers/e2e-app';
import { seedDemoDealer, SIM_ORIGIN, DemoDealer } from '../helpers/demo-dealer';

type Body = {
  conversationId: string;
  reply: string;
  cards: Array<Record<string, unknown>>;
};

/**
 * A shopper asks for something only a person can give (out-the-door price, a callback, a
 * salesperson). The assistant collects first name, last name and a phone or email, creates
 * ONE lead with those fields (plus the registration ZIP for an out-the-door request), and only
 * then says a specialist will reach out.
 */
describe('specialist lead: natural contact collection', () => {
  let ctx: E2eCtx;
  let d: DemoDealer;
  const http = () => request(ctx.app.getHttpServer());
  let token: string;

  const chat = () => {
    let cid: string | undefined;
    const say = async (message: string, vin?: string) => {
      const r = await http()
        .post('/api/chat')
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', SIM_ORIGIN)
        .send({ message, conversationId: cid, ...(vin ? { vin } : {}) });
      expect(r.status).toBe(201);
      const b = unwrap<Body>(r.body);
      cid = b.conversationId;
      return b;
    };
    const leads = async () => {
      const conv = await ctx.prisma.conversation.findFirst({
        where: { tenantId: d.tenantId, externalKey: cid },
        select: { id: true },
      });
      return conv
        ? ctx.prisma.lead.findMany({
            where: { tenantId: d.tenantId, conversationId: conv.id },
          })
        : [];
    };
    return { say, leads, cid: () => cid };
  };

  /**
   * The promise must match what the system did: "on its way" only when a delivery to the store
   * was queued for this lead (an ADF delivery row, or the generic CRM webhook); otherwise the
   * request is called saved, never on its way.
   */
  const expectHandoff = async (
    reply: string,
    leadId: string,
    via: 'phone' | 'email',
  ) => {
    const deliveries = await ctx.prisma.leadDelivery.count({
      where: { tenantId: d.tenantId, leadId },
    });
    const queued = deliveries > 0 || !!process.env.CRM_WEBHOOK_URL?.trim();
    if (queued)
      expect(reply).toMatch(
        new RegExp(
          `on its way to .*team, and they'll follow up by ${via}\\.`,
          'i',
        ),
      );
    else {
      expect(reply).toMatch(
        /I've saved your request for .*team\. I can't confirm it has reached them yet/i,
      );
      expect(reply).not.toMatch(/on its way|follow up/i);
    }
  };

  beforeAll(async () => {
    ctx = await createE2eApp();
    d = await seedDemoDealer(ctx.app, ctx.prisma, 'specialist-lead', {});
    const t = await http()
      .post('/api/public/widget-token')
      .set('Origin', SIM_ORIGIN)
      .send({ tenantSlug: d.slug, locationSlug: 'main' });
    token = unwrap<{ token: string }>(t.body).token;
  }, 60_000);
  afterAll(async () => ctx.app.close());

  it('callback: asks name, then last name, then phone or email; promises only after the lead exists', async () => {
    const c = chat();
    const r1 = await c.say('Can someone call me?');
    expect(r1.reply).toMatch(/first and last name/i);
    expect(r1.reply).not.toMatch(/will reach out/i);
    expect(await c.leads()).toHaveLength(0);

    const r2 = await c.say('Maria');
    expect(r2.reply).toMatch(/last name/i);

    const r3 = await c.say('Garcia');
    expect(r3.reply).toMatch(/phone number or email/i);
    expect(r3.reply).not.toMatch(/will reach out/i);
    expect(await c.leads()).toHaveLength(0);

    const r4 = await c.say('312-555-0142');
    expect(r4.reply).toMatch(/^Thanks, Maria\./);
    expect(r4.reply).not.toMatch(/confirmed|sent|booked/i);
    const leads = await c.leads();
    expect(leads).toHaveLength(1);
    await expectHandoff(r4.reply, leads[0].id, 'phone');
    expect(leads[0]).toMatchObject({
      firstName: 'Maria',
      lastName: 'Garcia',
      phone: '3125550142',
    });

    // Later turns never create a second lead or repeat the promise.
    const r5 = await c.say('thanks!');
    expect(r5.reply).not.toMatch(/on its way to|saved your request/i);
    expect(await c.leads()).toHaveLength(1);
  });

  it('callback request is marked as a callback on the lead', async () => {
    const c = chat();
    await c.say('Can someone call me back?');
    await c.say('Lena Park');
    await c.say('312-555-0190');
    const leads = await c.leads();
    expect(leads).toHaveLength(1);
    expect(leads[0].source).toBe('widget_callback');
  });

  it('"talk to a person" with no CRM webhook goes to the store as a lead, not an unwatched escalation', async () => {
    delete process.env.CRM_WEBHOOK_URL;
    const c = chat();
    const r1 = await c.say('can I talk to a person?');
    expect(r1.reply).not.toMatch(/can.t reach the team from this chat yet/i);
    expect(r1.reply).toMatch(/name/i);
    await c.say('Omar Haddad');
    const done = await c.say('omar.haddad@example.com');
    expect(done.reply).not.toMatch(/confirmed|picked it up|connected you/i);
    const made = await c.leads();
    expect(made).toHaveLength(1);
    await expectHandoff(done.reply, made[0].id, 'email');
    const conv = await ctx.prisma.conversation.findFirstOrThrow({
      where: { tenantId: d.tenantId, externalKey: c.cid() },
      select: { id: true },
    });
    const rows = await ctx.prisma.escalation.findMany({
      where: { conversationId: conv.id },
      select: { reason: true },
    });
    expect(rows).toEqual([]);
  });

  it('name and email in one reply: still asks the last name once, then creates the lead', async () => {
    const c = chat();
    await c.say('I want to talk to a salesperson');
    const r = await c.say('Sam, sam.lee@example.com');
    expect(r.reply).toMatch(/last name/i);
    expect(await c.leads()).toHaveLength(0);
    const r2 = await c.say('Lee');
    const leads = await c.leads();
    expect(leads).toHaveLength(1);
    await expectHandoff(r2.reply, leads[0].id, 'email');
    expect(leads[0]).toMatchObject({
      firstName: 'Sam',
      lastName: 'Lee',
      email: 'sam.lee@example.com',
    });
  });

  it('a shopper who skips the last name is not asked twice and still gets a lead', async () => {
    const c = chat();
    await c.say('Can someone call me?');
    await c.say('Pat');
    const r = await c.say("I'd rather not say, my number is 312-555-0177");
    expect(r.reply).not.toMatch(/last name/i);
    const leads = await c.leads();
    expect(leads).toHaveLength(1);
    await expectHandoff(r.reply, leads[0].id, 'phone');
    expect(leads[0].lastName).toBeNull();
  });

  it('out-the-door price: the registration ZIP rides on the lead', async () => {
    const c = chat();
    const v = d.vehicles.find((x) => x.status === 'AVAILABLE') ?? d.vehicles[0];
    const log: string[] = [];
    const say = async (m: string, vin?: string) => {
      const b = await c.say(m, vin);
      log.push(`> ${m}\n${b.reply}`);
      return b;
    };
    await say(`Tell me about this ${v.model}`, v.vin);
    await say('What is the out the door price?');
    await say('60659');
    const r = await say('Alex Rivera');
    if (!/phone number or email/i.test(r.reply))
      throw new Error(log.join('\n---\n'));
    const done = await say('alex.rivera@example.com');
    const leads = await c.leads();
    expect(leads).toHaveLength(1);
    await expectHandoff(done.reply, leads[0].id, 'email');
    expect(leads[0]).toMatchObject({
      firstName: 'Alex',
      lastName: 'Rivera',
      email: 'alex.rivera@example.com',
      zipCode: '60659',
    });
  });

  it('ordinary questions never ask for contact details', async () => {
    const c = chat();
    const r = await c.say("what's the difference between AWD and 4WD?");
    expect(r.reply).not.toMatch(/first and last name|phone number or email/i);
    expect(await c.leads()).toHaveLength(0);
  });
});
