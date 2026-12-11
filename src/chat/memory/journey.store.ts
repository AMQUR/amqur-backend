import {
  requestedSyntheticMark,
  setTurnSynthetic,
  turnIsSynthetic,
} from '../../test-traffic/traffic-context';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { PendingQuestion } from '../understanding/turn-understanding';
import type { LeadSignal } from '../../leads/lead-scoring';

export type Department = 'sales' | 'service' | 'parts' | 'finance';

/** What the assistant just offered/asked — gives "yes", "no", "why", "send it" a meaning. */
export type OfferKind =
  | 'payment'
  | 'otd'
  | 'visit'
  | 'credit'
  | 'handoff'
  | 'similar'
  | 'show_vehicles'
  | 'pick_vehicle'
  | 'discovery'
  | 'contact'
  | 'zip'
  | 'date'
  | 'service'
  | 'adjust_payment'
  | 'choice'
  | 'other';

export type JourneyState = {
  v: 2;
  language?: 'en' | 'es';
  languageLocked?: boolean;
  department?: Department | null;
  pending?: PendingQuestion;
  criteria: {
    make?: string;
    model?: string;
    year?: number;
    yearMin?: number;
    maxPrice?: number;
    maxMileage?: number;
    color?: string;
    bodyType?: string;
    drivetrain?: string;
    condition?: 'new' | 'used' | 'certified';
    fuel?: 'electric' | 'hybrid' | 'gas' | 'diesel';
    features?: string[];
  };
  visibleVins: string[];
  /** Lowercase models of vehicles shown/selected — lets "that Wrangler" resolve to them. */
  visibleModels?: string[];
  visibleTrims?: string[];
  /** Vehicles the customer passed on ("not that one") — not re-suggested first. */
  rejectedVins?: string[];
  selectedVin?: string;
  /** Human label for the selected vehicle (e.g. "black 2024 Jeep Wrangler Sport S") */
  selectedLabel?: string;
  /** Stock number and inventory status of the selected vehicle, as last read from inventory. */
  selectedStock?: string;
  selectedStatus?: string;
  /** Purchase intent ("how do I buy it now") — one record per vehicle, visible to sales staff. */
  purchase?: {
    vin: string;
    stock?: string;
    status?: string;
    escalationId?: string;
    notified?: boolean;
    requestedAt: string;
  };
  /** How many times in a row the assistant could not help — varies the fallback wording. */
  fallbacks?: number;
  /**
   * The assistant's last question and what a "yes" to it would mean. Valid only for the very
   * next turn (`turn`); after that a bare "yes" no longer triggers anything.
   */
  lastOffer?: {
    kind: OfferKind;
    text: string;
    vin?: string;
    department?: Department | null;
    turn: number;
  };
  compareVins: string[];
  savedVins: string[];
  payment: {
    maxMonthly?: number;
    downPayment?: number;
    termMonths?: number;
    customerApr?: number;
    leaseOrPurchase?: 'lease' | 'purchase' | 'cash';
    lastEstimate?: {
      vin: string;
      monthly: number;
      apr: number;
      aprSource: string;
      termMonths: number;
      downPayment: number;
      tradeEquity: number;
      includesTaxAndFees: boolean;
      policyVersion: string;
    };
  };
  /**
   * The listing on the dealer-site page the customer has open, as published on that page
   * (reported by the browser, validated; not a system-of-record fact and not availability).
   */
  pageVehicle?: {
    vin: string;
    stock?: string;
    year?: number;
    make?: string;
    model?: string;
    trim?: string;
    condition?: string;
    mileage?: number;
    color?: string;
    bodyType?: string;
    fuelType?: string;
    path?: string;
    asOf: string;
  };
  trade?: {
    requestId?: string;
    year?: number;
    make?: string;
    model?: string;
    mileage?: number;
    payoff?: number;
  };
  contact: {
    firstName?: string;
    lastName?: string;
    phone?: string;
    email?: string;
    preferredContact?: 'phone' | 'email' | 'sms';
    consentToText?: boolean;
  };
  leadId?: string;
  /** This conversation matched a lead another conversation created (docs/LEAD_DEDUPE.md). */
  duplicateOf?: { leadId: string; engagementId: string; told?: boolean };
  appointment?: {
    id: string;
    type: string;
    status: string;
    requestedDate?: string | null;
    requestedTime?: string | null;
    outcome: string;
    /** True when the confirmation came from a sandbox (demo) scheduler — said on every mention. */
    sandbox?: boolean;
  };
  /** appointment being collected (missing date/time) */
  draftAppointment?: {
    type: 'SALES' | 'TEST_DRIVE' | 'SERVICE' | 'PARTS' | 'FINANCE';
    serviceNeed?: string;
    note?: string;
    /** Date/time pieces already given ("Friday", then "morning") — merged across turns. */
    when?: import('../../common/time/date-phrase').ResolvedWhen;
    /** Set when the booking paused to collect contact first (scheduler slots need it). */
    resumeAfterContact?: boolean;
  };
  service?: {
    need?: string;
    vin?: string;
    amenityAsked?: string;
    /** The customer's OWN vehicle being serviced — kept apart from the sales selection. */
    vehicle?: { year?: number; make?: string; model?: string };
  };
  /** Out-the-door quote request (cash or finance — never requires a credit application). */
  otd?: {
    requestId?: string;
    vin?: string;
    paymentMethod?: 'CASH' | 'FINANCE' | 'LEASE' | 'UNDECIDED';
    zip?: string;
    /** City the customer gave when they don't have a ZIP yet. */
    registrationPlace?: string;
    estimated?: boolean;
  };
  /**
   * Dollar figure the customer stated whose role (price, down, OTD) is not settled.
   * Kept off the selected vehicle until they say what it is.
   */
  statedFigure?: {
    amount: number;
    role: 'price' | 'down' | 'otd' | 'unclear';
    vin?: string;
  };
  /** Customer-reported incident. Allegations stay unverified. */
  incident?: {
    severity: 'dissatisfaction' | 'allegation' | 'danger';
    safeNow?: boolean;
    reportedNames: string[];
    /** Do not ask for a phone number while danger is being described. */
    withholdContact: boolean;
  };
  /** Conversational memory: greetings exchanged, browsing mode. */
  social?: {
    greeted?: boolean;
    askedHowAreYou?: boolean;
    browsing?: boolean;
    demoNoted?: boolean;
    experimentExposed?: boolean;
  };
  parts?: {
    inquiryId?: string;
    need?: string;
    vin?: string;
    partNumber?: string;
    vehicle?: { year?: number; make?: string; model?: string };
  };
  finance?: {
    requestId?: string;
    creditLinkOffered?: boolean;
    /** The link shown was a labeled demo preview, not a live destination. */
    creditPreview?: boolean;
  };
  handoff?: { escalationId?: string; notified?: boolean; queued?: boolean };
  /**
   * The shopper asked for something only a person can give (an out-the-door number, a call
   * back, a salesperson). Contact details are collected for a lead, and the shopper is told a
   * specialist will reach out only once that lead exists.
   */
  specialist?: {
    reason: 'otd' | 'callback' | 'salesperson';
    lastNameAskedTurn?: number;
    promised?: boolean;
  };
  /** customer questions we could not answer yet — resolved before pushing a CTA */
  openQuestions: string[];
  recentOpeners: string[];
  /** How many optional rapport openers were used (daypart/weather); capped by policy. */
  rapportCount?: number;
  lastReplySig?: string;
  /** last follow-up question asked (key + turn number) — used to avoid nagging */
  lastAsked?: { key: PendingQuestion; turn: number };
  turnCount: number;
  signals: LeadSignal[];
  attribution?: {
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
    referrerClass?: string;
    pageType?: string;
    landingVin?: string;
  };
  timeline?: string;
  /** Structured cards offered to this conversation (flag `salesDeskCards`). */
  salesDesk?: import('../sales-desk/sales-desk.types').SalesDeskState;
  /** GROUP-SITE conversation only: store preference, bound rooftop, last listed vehicles. */
  groupRouting?: import('../../group-routing/group-routing.types').GroupRoutingState;
  /** ROOFTOP conversation opened from the group site (written by the server only). */
  groupOrigin?: import('../../group-routing/group-routing.types').GroupOrigin;
};

export function emptyJourney(): JourneyState {
  return {
    v: 2,
    criteria: {},
    visibleVins: [],
    compareVins: [],
    savedVins: [],
    payment: {},
    contact: {},
    openQuestions: [],
    recentOpeners: [],
    turnCount: 0,
    signals: [],
  };
}

/** Upgrade legacy (v1 ConversationInventoryState) rows without losing customer context. */
export function upgradeState(raw: unknown): JourneyState {
  const base = emptyJourney();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  if (r.v === 2) {
    return {
      ...base,
      ...(r as Partial<JourneyState>),
      criteria: { ...(r.criteria as object) },
      payment: { ...(r.payment as object) },
      contact: { ...(r.contact as object) },
    } as JourneyState;
  }
  const lead = (r.lead ?? {}) as Record<string, unknown>;
  return {
    ...base,
    selectedVin: typeof r.selectedVin === 'string' ? r.selectedVin : undefined,
    visibleVins: Array.isArray(r.visibleVins)
      ? (r.visibleVins as string[])
      : [],
    compareVins: Array.isArray(r.compareVins)
      ? (r.compareVins as string[])
      : [],
    criteria: {
      year: typeof r.year === 'number' ? r.year : undefined,
      maxPrice: typeof r.maxPrice === 'number' ? r.maxPrice : undefined,
      color: typeof r.color === 'string' ? r.color : undefined,
      bodyType: typeof r.bodyType === 'string' ? r.bodyType : undefined,
      drivetrain: typeof r.drivetrain === 'string' ? r.drivetrain : undefined,
    },
    payment: {
      maxMonthly:
        typeof r.maxMonthlyPayment === 'number'
          ? r.maxMonthlyPayment
          : undefined,
      downPayment:
        typeof r.downPayment === 'number' ? r.downPayment : undefined,
      termMonths: typeof r.termMonths === 'number' ? r.termMonths : undefined,
    },
    contact: {
      firstName:
        typeof lead.firstName === 'string' ? lead.firstName : undefined,
      lastName: typeof lead.lastName === 'string' ? lead.lastName : undefined,
      phone: typeof lead.phone === 'string' ? lead.phone : undefined,
      email: typeof lead.email === 'string' ? lead.email : undefined,
    },
    language: r.language === 'es' ? 'es' : undefined,
    turnCount:
      typeof r.conversationTurnCount === 'number' ? r.conversationTurnCount : 0,
  };
}

export type TurnSession = {
  conversationId: string;
  externalKey: string;
  tenantId: string;
  locationId: string | null;
  channel: string;
  state: JourneyState;
  version: number;
  aiPaused: boolean;
  handoffState: string;
  isNew: boolean;
  /** Test traffic (docs/TEST_TRAFFIC.md) — the conversation row's own flag. */
  isSynthetic?: boolean;
  testRunId?: string | null;
};

/**
 * PostgreSQL is the source of truth for conversation state. Every turn loads fresh state
 * (correct across API replicas) and saves with optimistic concurrency on `stateVersion`.
 * Message writes are awaited and throw — a failed write must never be acknowledged.
 */
@Injectable()
export class JourneyStore {
  private readonly logger = new Logger(JourneyStore.name);

  constructor(private readonly prisma: PrismaService) {}

  async load(
    tenantId: string,
    locationId: string | null | undefined,
    externalKey: string,
    channel: 'WIDGET' | 'SMS' | 'EMAIL' | 'WHATSAPP' | 'VOICE' = 'WIDGET',
  ): Promise<TurnSession> {
    let row = await this.prisma.conversation.findUnique({
      where: { tenantId_externalKey: { tenantId, externalKey } },
    });
    let isNew = false;
    if (!row) {
      try {
        // Only a conversation CREATED on a turn that carried a valid test-run token is marked.
        const mark = requestedSyntheticMark();
        row = await this.prisma.conversation.create({
          data: {
            tenantId,
            locationId: locationId ?? null,
            externalKey,
            channel,
            ...(mark
              ? {
                  isSynthetic: true,
                  testRunId: mark.testRunId,
                  trafficClass: 'TEST_RUN',
                }
              : {}),
            state: emptyJourney() as unknown as Prisma.InputJsonValue,
          },
        });
        isNew = true;
      } catch (e: unknown) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002'
        ) {
          row = await this.prisma.conversation.findUniqueOrThrow({
            where: { tenantId_externalKey: { tenantId, externalKey } },
          });
        } else throw e;
      }
    }
    // Everything written for the rest of the turn follows THIS conversation's flag: an
    // existing real conversation stays real even when a token is presented later.
    setTurnSynthetic(
      row.isSynthetic ? { testRunId: row.testRunId ?? null } : null,
    );
    return {
      isSynthetic: row.isSynthetic === true,
      testRunId: row.testRunId ?? null,
      conversationId: row.id,
      externalKey,
      tenantId,
      locationId: row.locationId ?? locationId ?? null,
      channel: row.channel ?? channel,
      state: upgradeState(row.state),
      version: row.stateVersion,
      aiPaused: row.aiPaused,
      handoffState: row.handoffState,
      isNew,
    };
  }

  /** Persist state; on a concurrent write from another replica, merge and retry once. */
  async save(
    s: TurnSession,
    extra: Prisma.ConversationUpdateManyMutationInput = {},
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await this.prisma.conversation.updateMany({
        where: { id: s.conversationId, stateVersion: s.version },
        data: {
          ...extra,
          state: s.state as unknown as Prisma.InputJsonValue,
          stateVersion: { increment: 1 },
          lastActivityAt: new Date(),
          language: s.state.language ?? undefined,
        },
      });
      if (res.count === 1) {
        s.version += 1;
        return;
      }
      const fresh = await this.prisma.conversation.findUniqueOrThrow({
        where: { id: s.conversationId },
      });
      const theirs = upgradeState(fresh.state);
      // Merge: our turn's values win, but keep durable ids/signals the other writer added.
      s.state = {
        ...theirs,
        ...s.state,
        signals: [...new Set([...theirs.signals, ...s.state.signals])],
        savedVins: [...new Set([...theirs.savedVins, ...s.state.savedVins])],
        leadId: s.state.leadId ?? theirs.leadId,
      };
      s.version = fresh.stateVersion;
      s.aiPaused = fresh.aiPaused;
      this.logger.warn(
        `conversation ${s.conversationId} concurrent update — merged (attempt ${attempt + 1})`,
      );
    }
    throw new Error('conversation_state_conflict');
  }

  async appendMessage(
    s: Pick<TurnSession, 'conversationId'>,
    role: 'USER' | 'ASSISTANT' | 'SYSTEM',
    content: string,
    metadata?: Record<string, unknown>,
  ) {
    return this.prisma.message.create({
      data: {
        conversationId: s.conversationId,
        role,
        content: content.slice(0, 20_000),
        metadata: metadata as Prisma.InputJsonValue | undefined,
        ...(turnIsSynthetic() ? { isSynthetic: true } : {}),
      },
    });
  }

  /**
   * One visitor's transcript across the conversations the group router linked (this rooftop
   * turn's own conversation plus the group-site conversation that handed off to it), oldest
   * first. Ids and the tenant allow-list come from server-side routing state, never from the
   * request. A turn the router recorded in both conversations appears once.
   */
  async recentMessagesAcross(
    conversationIds: string[],
    allowedTenantIds: string[],
    take = 12,
  ) {
    const ids = [...new Set(conversationIds.filter(Boolean))];
    const tenants = [...new Set(allowedTenantIds.filter(Boolean))];
    if (!ids.length || !tenants.length) return [];
    const rows = await this.prisma.message.findMany({
      // Fail closed: a conversation outside the allowed tenants contributes nothing.
      where: {
        conversationId: { in: ids },
        conversation: { tenantId: { in: tenants } },
      },
      orderBy: { createdAt: 'desc' },
      take,
      select: { role: true, content: true, createdAt: true },
    });
    const out: typeof rows = [];
    for (const r of rows.reverse()) {
      const dup = out
        .slice(-4)
        .some(
          (o) =>
            o.role === r.role &&
            o.content === r.content &&
            Math.abs(o.createdAt.getTime() - r.createdAt.getTime()) < 15_000,
        );
      if (!dup) out.push(r);
    }
    return out;
  }

  async recentMessages(conversationId: string, take = 12) {
    const rows = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take,
      select: { role: true, content: true, createdAt: true },
    });
    return rows.reverse();
  }
}
