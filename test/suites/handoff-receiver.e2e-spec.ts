import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createE2eApp, E2eCtx, unwrap } from '../helpers/e2e-app';
import { seedDemoDealer, SIM_ORIGIN, DemoDealer } from '../helpers/demo-dealer';

type Body = {
  conversationId: string;
  reply: string;
  cards: Array<Record<string, unknown>>;
};

/**
 * Regression for the live Jeep of Chicago defect (2026-12-06): "can I talk to a person?" got
 * "I can't connect you to a person" while the store's handoff flag was on. Root cause: the
 * no-delivery shortcut looked only at leadCapture/appointments and never at handoff. A person
 * request now goes to the handoff path only when handoff is on AND this rooftop has a receiver
 * that delivers it; otherwise the store's own number, without promising anyone will call.
 */
describe('human handoff follows the real receiver', () => {
  let ctx: E2eCtx;
  let d: DemoDealer;
  let token: string;
  let hook: http.Server;
  const received: Array<Record<string, unknown>> = [];
  const api = () => request(ctx.app.getHttpServer());

  const chat = () => {
    let cid: string | undefined;
    return {
      cid: () => cid,
      say: async (message: string) => {
        const r = await api()
          .post('/api/chat')
          .set('Authorization', `Bearer ${token}`)
          .set('Origin', SIM_ORIGIN)
          .send({ message, conversationId: cid });
        expect(r.status).toBe(201);
        const b = unwrap<Body>(r.body);
        cid = b.conversationId;
        return b;
      },
    };
  };
  const escalationsFor = async (cid?: string) => {
    const conv = await ctx.prisma.conversation.findFirst({
      where: { tenantId: d.tenantId, externalKey: cid },
      select: { id: true },
    });
    return conv
      ? ctx.prisma.escalation.findMany({ where: { conversationId: conv.id } })
      : [];
  };

  beforeAll(async () => {
    delete process.env.CRM_WEBHOOK_URL;
    delete process.env.HANDOFF_EMAIL_FROM;
    hook = http
      .createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          received.push(JSON.parse(body || '{}'));
          res.writeHead(200).end('{}');
        });
      })
      .listen(0);
    ctx = await createE2eApp();
    // The real rooftop slug, so the verified store directory (and its phone) applies.
    d = await seedDemoDealer(ctx.app, ctx.prisma, 'jeep-of-chicago', {
      flags: { leadCapture: false, appointments: false, handoff: true },
    });
    const t = await api()
      .post('/api/public/widget-token')
      .set('Origin', SIM_ORIGIN)
      .send({ tenantSlug: d.slug, locationSlug: 'main' });
    token = unwrap<{ token: string }>(t.body).token;
  }, 60_000);
  afterAll(async () => {
    delete process.env.CRM_WEBHOOK_URL;
    hook.close();
    await ctx.app.close();
  });

  it('no receiver: short, truthful, store number, no promise, nothing claimed as sent', async () => {
    const c = chat();
    const r = await c.say('can I talk to a person?');
    expect(r.reply).toMatch(/can.t reach the team from this chat yet/i);
    expect(r.reply).not.toMatch(
      /will (call|reach|contact)|connected|notified the team|sent this/i,
    );
    expect(
      r.reply.split(/[.!?](\s|$)/).filter((x) => x?.trim()).length,
    ).toBeLessThanOrEqual(3);
    const dealer = r.cards.find((k) => k.kind === 'dealership');
    expect(JSON.stringify(dealer)).toContain('773');
    // The North store only: never the South CDJR store on Jeep of Chicago's own site.
    expect(JSON.stringify(r.cards)).not.toMatch(/7340 S Western/i);
    expect(received).toHaveLength(0);
  });

  it('Spanish request, no receiver: same honest path in Spanish', async () => {
    const r = await chat().say('quiero hablar con una persona');
    expect(r.reply).toMatch(/todavía no puedo comunicarme con el equipo/i);
    expect(received).toHaveLength(0);
  });

  it('no receiver: a "yes" to an earlier reach-out offer logs nothing and points to the store', async () => {
    // Production 2026-12-07: a model-written "want the parts team to reach out?" was taken as
    // a handoff offer; the "yes" then wrote an escalation that nobody receives.
    const c = chat();
    await c.say('do you carry a lower control arm for a 2019 Ram 1500?');
    const conv = await ctx.prisma.conversation.findFirstOrThrow({
      where: { tenantId: d.tenantId, externalKey: c.cid() },
      select: { id: true, state: true },
    });
    const state = (conv.state ?? {}) as Record<string, unknown>;
    await ctx.prisma.conversation.update({
      where: { id: conv.id },
      data: {
        state: {
          ...state,
          lastOffer: {
            kind: 'handoff',
            text: 'Want me to have the parts team reach out?',
            department: 'parts',
            turn: state.turnCount ?? 0,
          },
        },
      },
    });
    const r = await c.say('yes');
    expect(r.reply).not.toMatch(
      /logged this for the team|saved your|will (call|reach|contact)/i,
    );
    expect(r.reply).toMatch(/can.t reach the team from this chat yet/i);
    expect(r.cards.some((k) => k.kind === 'handoff')).toBe(false);
    expect(await escalationsFor(c.cid())).toHaveLength(0);
    expect(received).toHaveLength(0);
  });

  it('no receiver and no store directory: a "yes" still logs nothing and says so plainly', async () => {
    const other = await seedDemoDealer(
      ctx.app,
      ctx.prisma,
      'demo-no-directory',
      {
        flags: { leadCapture: false, appointments: false, handoff: true },
      },
    );
    const tk = await api()
      .post('/api/public/widget-token')
      .set('Origin', SIM_ORIGIN)
      .send({ tenantSlug: other.slug, locationSlug: 'main' });
    const otherToken = unwrap<{ token: string }>(tk.body).token;
    let cid: string | undefined;
    const say = async (message: string) => {
      const r = await api()
        .post('/api/chat')
        .set('Authorization', `Bearer ${otherToken}`)
        .set('Origin', SIM_ORIGIN)
        .send({ message, conversationId: cid });
      expect(r.status).toBe(201);
      const b = unwrap<Body>(r.body);
      cid = b.conversationId;
      return b;
    };
    await say('do you have floor mats for a 2021 sedan?');
    const conv = await ctx.prisma.conversation.findFirstOrThrow({
      where: { tenantId: other.tenantId, externalKey: cid },
      select: { id: true, state: true },
    });
    const state = (conv.state ?? {}) as Record<string, unknown>;
    await ctx.prisma.conversation.update({
      where: { id: conv.id },
      data: {
        state: {
          ...state,
          lastOffer: {
            kind: 'handoff',
            text: 'Want me to have someone from the team reach out?',
            turn: state.turnCount ?? 0,
          },
        },
      },
    });
    const r = await say('yes');
    expect(r.reply).toMatch(/can.t reach the team from this chat yet/i);
    expect(r.reply).not.toMatch(
      /logged this for the team|will (call|reach|contact)/i,
    );
    expect(r.cards.some((k) => k.kind === 'handoff')).toBe(false);
    const rows = await ctx.prisma.escalation.findMany({
      where: { tenantId: other.tenantId },
    });
    expect(rows).toHaveLength(0);
    expect(received).toHaveLength(0);
  });

  it('with a receiver: one escalation, delivered once, reply says sent but not picked up', async () => {
    process.env.CRM_WEBHOOK_URL = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/handoff`;
    const c = chat();
    await c.say('hi, I am looking at a Wrangler');
    const r = await c.say('can I talk to a person?');
    expect(r.reply).toMatch(/sent this to the team/i);
    expect(r.reply).toMatch(/nobody.s picked it up yet/i);
    expect(r.reply).not.toMatch(/connected you|someone will call/i);
    expect(
      r.cards.some((k) => k.kind === 'handoff' && k.state === 'notified'),
    ).toBe(true);

    const again = await c.say('hello? I want a real person');
    expect(again.reply).not.toMatch(/can.t reach the team/i);
    const rows = await escalationsFor(c.cid());
    expect(rows).toHaveLength(1);
    expect(rows[0].notifiedAt).not.toBeNull();
    expect(received.filter((p) => p.escalationId === rows[0].id)).toHaveLength(
      1,
    );
    expect(received[0]).toMatchObject({
      event: 'HUMAN_HANDOFF',
      tenantId: d.tenantId,
    });
  });
});
