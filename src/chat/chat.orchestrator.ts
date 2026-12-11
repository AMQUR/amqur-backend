import { Injectable, Logger } from '@nestjs/common';
import { EscalationUrgency } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  JourneyState,
  OfferKind,
  JourneyStore,
  TurnSession,
} from './memory/journey.store';
import {
  hasIntent,
  PendingQuestion,
  TurnIntent,
  TurnUnderstanding,
  understandTurn,
} from './understanding/turn-understanding';
import { InventoryEngine, vehicleHasFeature } from './engines/inventory.engine';
import {
  groupConversationCapability,
  groupScopeFor,
  groupSearchGate,
} from '../group-routing/group-read-scope';
import { leadSourceFor } from '../group-routing/group-origin';
import type { InventoryVehicle } from './types/vehicle.types';
import { PaymentService, PolicyEstimate } from '../payment/payment.service';
import {
  FinancialAssumptionPolicy,
  FinancialAssumptionPolicyService,
} from '../finance/financial-assumption-policy';
import { FinanceRequestService } from '../finance/finance-request.service';
import { CreditApplicationService } from '../finance/credit-application.service';
import { PartsInquiryService } from '../parts/parts-inquiry.service';
import { TradeService } from '../trade/trade.service';
import { AppraisalService } from '../trade/appraisal.service';
import { ExperimentsService } from '../experiments/experiments.service';
import {
  AppointmentRequestResult,
  AppointmentService,
} from '../appointments/appointment.service';
import { referenceNow } from '../common/time/reference-now';
import {
  HoursProfile,
  StoreHoursService,
} from '../locations/store-hours.service';
import { EscalationsService } from '../escalations/escalations.service';
import { handoffReceiver } from '../escalations/handoff-receiver';
import { vehicleKeyOf } from '../leads/lead-dedupe';
import type { DedupeFacts } from '../leads/lead-dedupe';
import { leadHandoffLine } from './dialogue/lead-handoff-line';
import {
  turnIsSynthetic,
  withTrafficScope,
} from '../test-traffic/traffic-context';
import {
  conditionSplit,
  withInventoryCounts,
  type InventoryCountSummary,
} from './dialogue/inventory-count-line';
import {
  isCustomerSellable,
  isListedUnit,
  listedLine,
  listedWording,
  neverGuaranteed,
  rewriteStockWords,
  vautoListingOnly,
} from '../integrations/vauto/customer-inventory-policy';
import { LeadsService } from '../leads/leads.service';
import { LeadSignal, scoreJourney } from '../leads/lead-scoring';
import {
  CapabilityName,
  CapabilityResult,
  CapabilityService,
} from '../capability/capability.service';
import { KnowledgeRetrievalService } from '../knowledge/knowledge-retrieval.service';
import { ConversationComposerService } from './compose/conversation-composer.service';
import { flagsBannedFinanceApprovalPhrases } from './compose/reply-validator';
import { LiveInfoService } from '../live-info/live-info.service';
import { mergePublicBranding } from '../common/types/public-branding';
import { generalAnswer } from './dialogue/general-knowledge';
import {
  needsModelUnderstanding,
  mergeInterpretation,
} from './understanding/model-interpretation';
import { ClaudeConversationService } from './claude/claude-conversation.service';
import { OpenConversationService } from './conversation/open-conversation.service';
import { isRecallQuestion } from './conversation/recall';
import {
  DEALER_FOCUSES,
  DEALER_DIRECTORY_PHONE_DIGITS,
  buildDealershipCard,
  dealerDirectoryFor,
  storesNamedIn,
  type DealerFocus,
  type DealerStore,
  type DealershipCard,
} from '../dealer-directory/dealer-directory';
import type { LlmLocalTool } from '../ai/llm.provider';
import {
  detectClaimTypes,
  GroundingGuardService,
} from '../source-authority/grounding-guard.service';
import {
  ClaimEvidence,
  ClaimEvidenceService,
  publicEvidence,
  verifiedFactsFrom,
} from '../source-authority/claim-evidence';
import { AnalyticsService } from '../analytics/analytics.service';
import { MetricsService } from '../observability/metrics.service';
import { OutboxService } from '../integrations/core/outbox.service';
import {
  redactCreditSensitive,
  redactForLlm,
} from '../common/security/sensitive-data';
import {
  chooseAcknowledgement,
  compose,
  deliveryHint,
  Lang,
  signature,
  stripFiller,
  tr,
} from './dialogue/dialogue-style';
import {
  chooseReplyWithinBudget,
  CONVERSATION_POLICY_VERSION,
  ensureServiceSchedulingFollowUp,
  isServiceSchedulingPending,
  planConciseResponse,
  shouldSuppressRankedFollowUp,
  type VerbosityMode,
} from './dialogue/conversation-policy';
import {
  decideRapport,
  DEFAULT_RAPPORT_CONFIG,
  parseRapportConfig,
} from './dialogue/contextual-rapport';
import { detectPressure } from './dialogue/prompt-injection';
import { PlaybookService } from './playbooks/playbook.service';
import { PlaybookDepartment } from '@prisma/client';
import {
  addDays as addDaysLocal,
  formatClock,
  parseIsoDate,
} from '../common/time/zoned-time';
import { CrmSyncService } from '../integrations/crm/crm-sync.service';
import { PriceQuoteService } from '../finance/price-quote.service';
import { estimateOutTheDoor, OtdLine } from '../finance/otd-quote';
import { answerDealershipFact } from './dialogue/dealership-facts';
import { incidentRank } from './safety/customer-incident';
import { seedOf, socialLine, vary } from './dialogue/social';
import { CampaignEngine } from '../messaging/campaign.engine';
import { ConsentService } from '../messaging/consent.service';
import {
  GRANT_NOT_EFFECTIVE_HANDSET_OPT_OUT,
  textStaysOffText,
} from '../messaging/handset-opt-out';
import { departmentFor } from '../appointments/appointment.service';
import type { Appointment } from '@prisma/client';
import { isoDate } from '../common/time/zoned-time';
import type {
  AppointmentPickerCard,
  LeadFormCard,
  LeadFormPurpose,
  PickerAppointmentType,
} from './sales-desk/sales-desk.types';
import {
  APPOINTMENT_SELECTED_MARKER,
  buildLeadForm,
  LEAD_SUBMITTED_MARKER,
  leadFormChannels,
  leadRefusalText,
  LeadSubmissionInput,
  validateLeadSubmission,
} from './sales-desk/lead-form';
import {
  buildPicker,
  departmentLabel,
  rememberPicker,
  settlePickersAfterBooking,
  bookingFamily,
  requestOnlyDays,
  resolveSelection,
  selectionRefusalText,
  usableProviderSlots,
} from './sales-desk/appointment-picker';
import {
  priceIncludesDealerFees,
  verifiedVdpUrl,
} from './sales-desk/vehicle-enrichment';
import type { ChatStreamStatusPhase } from './stream/chat-stream';

/** Real engine progress (inventory read, scheduler call, model compose) for the stream. */
export type ChatStatusEvent = { phase: ChatStreamStatusPhase; label?: string };

export type ChatProvenance = {
  sources: string[];
  inventoryAsOf?: string | null;
  disclaimer?: string;
  verifiedFactsOnly: boolean;
  /**
   * Whether a language model shaped this reply: `polished` (model rewrite of the server draft
   * passed the grounding guard), `answered` (model answered a knowledge question from verified
   * data), `discarded` (model output rejected by the grounding guard; draft sent), `none`.
   * Lets operators and the live-model evaluation prove genuine model replies.
   */
  languageModel?:
    | 'composed'
    | 'repaired'
    | 'polished'
    | 'answered'
    | 'conversation'
    | 'discarded'
    | 'none';
  /** Model that wrote a conversation-lane reply. */
  model?: string;
  /** Why the model's reply was not used (validator reasons), when it wasn't. */
  fallbackReason?: string;
  /** True when a language model helped understand this turn (proposal validated + merged). */
  modelInterpreted?: boolean;
};

export type ChatCard =
  | {
      kind: 'appointment';
      id: string;
      type: string;
      status: string;
      outcome: string;
      date: string | null;
      time: string | null;
      label: string;
      verified: boolean;
      /** Sales-desk fields (flag `salesDeskCards`); provider fields only with a receipt. */
      providerRef?: string | null;
      providerName?: string | null;
      rooftopName?: string | null;
      department?: string | null;
      timezone?: string | null;
      startsAt?: string | null;
      sandbox?: boolean;
    }
  | LeadFormCard
  | AppointmentPickerCard
  | {
      kind: 'credit_application';
      label: string;
      url: string;
      providerName: string | null;
      /** Customer-facing CTA, e.g. "Apply for Financing". */
      cta: string;
      /** Short reassurance shown under the CTA. */
      note: string;
      /** Non-production demo preview — card is labeled; click never reaches the vendor. */
      preview: boolean;
    }
  | {
      kind: 'otd_quote';
      id: string;
      vin: string;
      vehicleLabel: string;
      status: 'estimate' | 'requested';
      paymentMethod: 'CASH' | 'FINANCE' | 'LEASE' | 'UNDECIDED';
      lines: OtdLine[];
      total: number | null;
      assumptions: string[];
      missingInputs: string[];
      /** Always true: a preliminary figure, never a written dealer offer. */
      preliminary: true;
    }
  | { kind: 'finance_request'; id: string; status: string }
  | {
      kind: 'trade';
      id: string;
      summary: string;
      /** true only when a staff appraisal/offer (or licensed provider value) is shown */
      appraisalVerified: boolean;
      value?: {
        kind:
          | 'MARKET_ESTIMATE'
          | 'PRELIMINARY_ESTIMATE'
          | 'DEALER_APPRAISAL'
          | 'FINAL_OFFER';
        amount: number | null;
        low: number | null;
        high: number | null;
        expiresAt: string | null;
      } | null;
    }
  | {
      kind: 'parts';
      id: string;
      status: string;
      fitmentVerified: boolean;
      priceVerified: boolean;
      availabilityVerified: boolean;
      etaVerified: boolean;
      needsVin: boolean;
    }
  | {
      kind: 'handoff';
      state: 'requested' | 'queued' | 'notified' | 'recorded';
      escalationId: string;
    }
  | DealershipCard
  | {
      kind: 'hours';
      summary: string;
      openNow: boolean | null;
      timezone: string;
    }
  | {
      kind: 'payment';
      vin: string;
      vehicleLabel?: string;
      /** Finance estimate. Never a lease payment. */
      product: 'finance';
      status: 'estimate';
      monthly: number;
      apr: number;
      aprSource: string;
      termMonths: number;
      downPayment: number;
      tradeEquity: number;
      price: number;
      includesTaxAndFees: boolean;
      disclaimer: string;
      policyVersion: string;
    };

export type JourneySummary = {
  selectedVehicle?: { vin: string; label: string } | null;
  payment?: {
    vin: string;
    monthly: number;
    termMonths: number;
    downPayment: number;
    aprSource: string;
    product: 'finance';
    status: 'estimate';
    includesTaxAndFees: boolean;
  } | null;
  trade?: { summary: string; requestId?: string } | null;
  appointment?: {
    id: string;
    label: string;
    status: string;
    sandbox?: boolean;
  } | null;
  creditApplication?: { state: string } | null;
  otdQuote?: {
    status: string;
    total: number | null;
    vin?: string;
  } | null;
  service?: { need?: string; vehicle?: string } | null;
  parts?: { need?: string; status?: string } | null;
  handoff?: { state: string } | null;
};

export type ChatResponse = {
  reply: string;
  segments: string[];
  type?:
    | 'vehicle_carousel'
    | 'vehicle_compare'
    | 'vehicle_detail'
    | 'payment_summary'
    | 'staff_handling';
  vehicles?: InventoryVehicle[];
  monthlyPayment?: number;
  termMonths?: number;
  apr?: number;
  downPayment?: number;
  vehicleVin?: string;
  price?: number;
  cards: ChatCard[];
  quickReplies: string[];
  journey: JourneySummary;
  provenance: ChatProvenance;
  evidence: ReturnType<typeof publicEvidence>;
  conversation: {
    language: Lang;
    handoffState: string;
    aiPaused: boolean;
    pending: PendingQuestion;
  };
  delivery: {
    urgent: boolean;
    toolCount: number;
    minTypingMs: number;
    maxTypingMs: number;
  };
};

type Question = {
  key: PendingQuestion;
  text: string;
  priority: number;
  /** What a "yes" means; inferred from the key/text when not given. */
  offer?: OfferKind;
};

/** What the chosen follow-up question offers, so the next short reply can be interpreted. */
function offerFor(q: Question): OfferKind {
  if (q.offer) return q.offer;
  const byKey: Partial<Record<PendingQuestion, OfferKind>> = {
    confirm_credit_link: 'credit',
    confirm_handoff: 'handoff',
    appointment_date: 'date',
    appointment_time: 'date',
    contact_name: 'contact',
    contact_method: 'contact',
    otd_zip: 'zip',
    figure_meaning: 'choice',
    vehicle_choice: 'pick_vehicle',
    service_need: 'service',
    service_vehicle: 'service',
    payment_method: 'other',
  };
  if (byKey[q.key]) return byKey[q.key]!;
  const x = q.text.toLowerCase();
  if (
    /adjust the down payment|adjust .*term|another down payment|different down payment/.test(
      x,
    ) &&
    !/, or /.test(x)
  )
    return 'adjust_payment';
  if (
    /model you have your eye on|anything specific|something in mind|what are you looking for|narrow it down/.test(
      x,
    )
  )
    return 'discovery';
  // "A or B?" — a bare "yes" doesn't pick one.
  if (
    /\?\s*$/.test(x) &&
    /\b(?:or|o)\b (?:the |a |an )?[a-z-]+/.test(x) &&
    !/\bor (?:not|something|anything)\b/.test(x)
  )
    return 'choice';
  if (/per month|a month|payments? (?:might|would|look)|monthly/.test(x))
    return 'payment';
  if (/out-the-door|out the door/.test(x)) return 'otd';
  if (/credit application/.test(x)) return 'credit';
  if (/test[- ]drive|come in|come by|stop by|set up a time|visit/.test(x))
    return 'visit';
  if (/similar|other options|show you/.test(x)) return 'similar';
  if (/someone from the team|a person|reach out|confirm it for you/.test(x))
    return 'handoff';
  if (
    /model you have your eye on|anything specific|something in mind|what are you looking for|narrow it down/.test(
      x,
    )
  )
    return 'discovery';
  return 'other';
}

type Turn = {
  /**
   * Someone receives a person request from this turn: the CRM webhook, or this store's live,
   * verified lead route (leadCapture allowed), which delivers it to the store's CRM as a lead.
   */
  teamReachable: boolean;
  s: TurnSession;
  st: JourneyState;
  tenantId: string;
  locationId: string | null;
  lang: Lang;
  u: TurnUnderstanding;
  message: string;
  action?: string;
  answers: string[];
  narration: string[];
  questions: Question[];
  cards: ChatCard[];
  vehicles?: InventoryVehicle[];
  type?: ChatResponse['type'];
  legacyPayment?: {
    monthlyPayment: number;
    termMonths: number;
    apr: number;
    downPayment: number;
    vehicleVin: string;
    price: number;
  };
  evidence: ClaimEvidence[];
  sources: Set<string>;
  facts: string[];
  toolCount: number;
  languageModel: NonNullable<ChatProvenance['languageModel']>;
  modelInterpreted: boolean;
  fallbackReason?: string;
  /** Live data retrieved this turn (weather …), passed to the composer as its only live source. */
  live?: string;
  urgent: boolean;
  /** Skip model polish so safety wording cannot be rewritten. */
  lockReply?: boolean;
  /** A simulated (demo) vehicle was read this turn: the reply must be labeled as demo. */
  simulatedThisTurn?: boolean;
  /** True counts of this turn's conversation-lane inventory searches (for the count line). */
  inventoryCounts?: InventoryCountSummary[];
  quickReplies: string[];
  /** Social opener for this turn ("Hi there!") — replaces the generic acknowledgement. */
  socialPrefix?: string;
  isCorrection: boolean;
  capCache: Map<CapabilityName, Promise<CapabilityResult>>;
  hours?: HoursProfile | null;
  policy?: FinancialAssumptionPolicy;
  handled: Set<string>;
  conversationExtra: { handoffState?: string; aiPaused?: boolean };
  /** One-line vehicle ack folded into the next service scheduling question. */
  serviceVehicleAck?: string;
  // ── sales desk / stream (all optional; unset on a plain text turn) ──
  onStatus?: (e: ChatStatusEvent) => void;
  /** group-routing: the visitor's linked conversations, read together as one transcript. */
  linkedConversationIds?: string[];
  linkedTenantIds?: string[];
  /** Live reply text for the streaming endpoint (conversation lane only). */
  onTextDelta?: (text: string, reset?: boolean) => void;
  signal?: AbortSignal;
  statusSent?: Set<string>;
  salesDeskFlag?: Promise<boolean>;
  rooftopInfo?: { name: string; timezone: string };
  /** A provider slot picked from an appointment picker (booked through the adapter). */
  slotBooking?: {
    idempotencyKey: string;
    startUtc: string;
    providerSlotId?: string;
  };
  /** Why the scheduler/engine did not save the picked slot (set by the result narration). */
  slotRejected?: string;
  /** group-routing: the vehicle the group router resolved the customer's reference to. */
  pinnedVin?: string;
  /** group-routing: re-run the standing search after the customer chose a store. */
  resumeSearch?: boolean;
};

/** "red Wrangler" → "Wrangler rojo" for Spanish replies (plain colors only). */
function esColorLabel(label: string): string {
  const ES: Record<string, string> = {
    black: 'negro',
    white: 'blanco',
    red: 'rojo',
    blue: 'azul',
    gray: 'gris',
    grey: 'gris',
    silver: 'plateado',
    green: 'verde',
    yellow: 'amarillo',
    orange: 'naranja',
    brown: 'café',
    beige: 'beige',
    gold: 'dorado',
  };
  const m = /^(\w+)\s+(.+)$/.exec(label);
  return m && ES[m[1].toLowerCase()]
    ? `${m[2]} ${ES[m[1].toLowerCase()]}`
    : label;
}

function vehicleLabel(
  v: {
    year?: number;
    make?: string;
    model?: string;
    trim?: string;
    color?: string;
  },
  withColor = false,
) {
  return [
    // Named paint colors keep their casing ("Silver Zynith"); plain ones read naturally ("black").
    withColor && v.color
      ? /^(black|white|red|blue|gray|grey|silver|green|yellow|orange|brown|beige|gold|tan|maroon|purple)$/i.test(
          v.color.trim(),
        )
        ? v.color.trim().toLowerCase()
        : v.color.trim()
      : null,
    v.year,
    v.make,
    v.model,
    v.trim,
  ]
    .filter(Boolean)
    .join(' ');
}

function money(n: number) {
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

function dateLabel(iso: string | null | undefined, lang: Lang): string {
  const d = iso ? parseIsoDate(iso) : null;
  if (!d) return iso ?? '';
  const dt = new Date(Date.UTC(d.year, d.month - 1, d.day, 12));
  return dt.toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Concierge orchestrator: language & reasoning on top, tools underneath.
 *
 * understand (multi-intent) → update journey → run allowed tools (capability-gated,
 * tenant-scoped, provider-confirmed semantics) → compose ONE coherent reply with at most
 * one question → optional LLM polish (router + grounding guard) → durable save.
 *
 * Every business-changing write (appointment, finance, parts, trade, lead, escalation) is
 * awaited BEFORE the assistant acknowledges it. If it throws, the turn fails honestly.
 */
/** True when every phone number in the message is one of the directory's own store numbers. */
function quotesOnlyStoreNumbers(message: string): boolean {
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(message)) return false;
  const numbers = message.match(/\d[\d\s().-]{8,}\d/g) ?? [];
  return (
    numbers.length > 0 &&
    numbers.every((n) =>
      DEALER_DIRECTORY_PHONE_DIGITS.has(n.replace(/\D/g, '').slice(-10)),
    )
  );
}

@Injectable()
export class ChatOrchestrator {
  private readonly logger = new Logger(ChatOrchestrator.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: JourneyStore,
    private readonly inventory: InventoryEngine,
    private readonly payments: PaymentService,
    private readonly policies: FinancialAssumptionPolicyService,
    private readonly finance: FinanceRequestService,
    private readonly credit: CreditApplicationService,
    private readonly parts: PartsInquiryService,
    private readonly trade: TradeService,
    private readonly appointments: AppointmentService,
    private readonly hoursService: StoreHoursService,
    private readonly escalations: EscalationsService,
    private readonly leads: LeadsService,
    private readonly capabilities: CapabilityService,
    private readonly knowledge: KnowledgeRetrievalService,
    private readonly llm: ClaudeConversationService,
    private readonly composer: ConversationComposerService,
    private readonly liveInfo: LiveInfoService,
    private readonly grounding: GroundingGuardService,
    private readonly evidenceSvc: ClaimEvidenceService,
    private readonly analytics: AnalyticsService,
    private readonly metrics: MetricsService,
    private readonly outbox: OutboxService,
    private readonly crmSync: CrmSyncService,
    private readonly campaigns: CampaignEngine,
    private readonly consent: ConsentService,
    private readonly quotes: PriceQuoteService,
    private readonly appraisals: AppraisalService,
    private readonly experiments: ExperimentsService,
    private readonly playbooks: PlaybookService,
    private readonly openConversation: OpenConversationService,
  ) {}

  /** First greeting copy, optionally from a RUNNING greeting experiment (tone only). */
  private async greetingLine(t: Turn, salt: string) {
    const ex = await this.experiments.greetingFor(
      t.tenantId,
      t.locationId,
      t.s.externalKey,
      !!t.st.social?.experimentExposed,
    );
    if (ex && t.lang === 'en') {
      t.st.social = { ...t.st.social, experimentExposed: true };
      return ex.text;
    }
    return socialLine(
      'greetingFirst',
      t.lang,
      t.st.recentOpeners,
      this.seed(t, salt),
    );
  }

  // ───────────────────────────────────────── entry

  /**
   * Every turn runs inside a test-traffic scope (docs/TEST_TRAFFIC.md), whichever entry point
   * called it, so rows written for a synthetic conversation are stamped as synthetic.
   */
  handleMessage(
    input: Parameters<ChatOrchestrator['handleTurn']>[0],
  ): Promise<ChatResponse> {
    return withTrafficScope(() => this.handleTurn(input));
  }

  /** Internal: call handleMessage. Public only so its input type can be reused. */
  async handleTurn(input: {
    message?: string;
    action?: string;
    vin?: string;
    conversationId?: string;
    role?: string;
    tenantId: string;
    userId: string;
    locationId?: string | null;
    language?: string;
    pageContext?: {
      pageType?: string;
      vin?: string;
      stockNumber?: string;
      path?: string;
      vehicle?: {
        year?: number;
        make?: string;
        model?: string;
        trim?: string;
        condition?: string;
        mileage?: number;
        color?: string;
        bodyType?: string;
        fuelType?: string;
      };
      utmSource?: string;
      utmMedium?: string;
      utmCampaign?: string;
      referrerClass?: string;
    };
    /** Structured lead-form submission (action lead_capture). */
    lead?: LeadSubmissionInput;
    /** Structured appointment-picker choice (action appointment_select). */
    appointment?: {
      pickerId: string;
      slotId?: string;
      requestedDate?: string;
      requestedWindow?: string;
    };
    onStatus?: (e: ChatStatusEvent) => void;
    onTextDelta?: (text: string, reset?: boolean) => void;
    signal?: AbortSignal;
    /** Set only by the group-site router (never from the request body). */
    linkedConversationIds?: string[];
    linkedTenantIds?: string[];
    pinnedVin?: string;
    resumeSearch?: boolean;
  }): Promise<ChatResponse> {
    const started = Date.now();
    const tenantId = input.tenantId;
    const s = await this.store.load(tenantId, input.locationId, input.userId);
    const st = s.state;
    // ── sales-desk hook 1/7: a structured submission is never treated (or stored) as text.
    // The transcript gets a neutral marker; contact details never enter a message row.
    const structured = input.lead
      ? LEAD_SUBMITTED_MARKER
      : input.appointment
        ? APPOINTMENT_SELECTED_MARKER
        : null;
    const rawMessage = structured ? '' : (input.message ?? '').trim();
    let redacted = structured ?? redactCreditSensitive(rawMessage);
    // Where no lead or booking tool is connected, contact details typed into the chat cannot
    // reach anyone. They are masked before the message is stored, and the reply below gives
    // the store's own contact routes instead of collecting them.
    const typedContact =
      !structured &&
      (/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/.test(
        rawMessage,
      ) ||
        /[\w.+-]+@[\w-]+\.[\w.-]+/.test(rawMessage));
    const noDelivery = structured
      ? false
      : await this.noDeliveryRoute(tenantId, input.locationId);
    // A store's own published number quoted back ("is 773-423-3000 your sales line?") is not
    // the customer's contact detail.
    const quotesStoreNumber =
      typedContact && quotesOnlyStoreNumbers(rawMessage);
    const customerContact = typedContact && !quotesStoreNumber;
    if (customerContact && noDelivery) redacted = redactForLlm(redacted);

    // Critical: the customer's message is persisted before any processing (redacted).
    await this.store.appendMessage(s, 'USER', redacted, {
      ...(input.action ? { action: input.action } : {}),
      ...(input.vin ? { vin: input.vin.toUpperCase() } : {}),
    });
    this.metrics.increment('chat.requests');
    if (s.isNew)
      void this.analytics.trackEvent(
        tenantId,
        s.locationId,
        'conversation_start',
        { pageType: input.pageContext?.pageType ?? null },
        s.externalKey,
      );
    void this.analytics.trackEvent(
      tenantId,
      s.locationId,
      'message_sent',
      { action: input.action ?? null },
      s.externalKey,
    );

    if (input.pageContext) {
      // Page awareness: a vehicle detail page reports its published listing; any other page
      // clears it, so "this vehicle" never refers to a page the customer has left.
      const pc = input.pageContext;
      const pageVin = pc.vin?.toUpperCase();
      if (
        pc.pageType === 'vdp' &&
        pageVin &&
        /^[A-HJ-NPR-Z0-9]{17}$/.test(pageVin)
      ) {
        const v = pc.vehicle ?? {};
        st.pageVehicle = {
          vin: pageVin,
          ...(pc.stockNumber && /^[A-Za-z0-9-]{1,20}$/.test(pc.stockNumber)
            ? { stock: pc.stockNumber }
            : {}),
          ...(v.year ? { year: v.year } : {}),
          ...(v.make ? { make: v.make } : {}),
          ...(v.model ? { model: v.model } : {}),
          ...(v.trim ? { trim: v.trim } : {}),
          ...(v.condition ? { condition: v.condition } : {}),
          ...(typeof v.mileage === 'number' ? { mileage: v.mileage } : {}),
          ...(v.color ? { color: v.color } : {}),
          ...(v.bodyType ? { bodyType: v.bodyType } : {}),
          ...(v.fuelType ? { fuelType: v.fuelType } : {}),
          ...(pc.path ? { path: pc.path } : {}),
          asOf: new Date().toISOString(),
        };
        this.metrics.increment('chat.page_vehicle.received');
        void this.analytics.trackEvent(
          tenantId,
          s.locationId,
          'vehicle_page_context',
          { condition: v.condition ?? null, make: v.make ?? null },
          s.externalKey,
        );
      } else if (pc.pageType) {
        st.pageVehicle = undefined;
      }
      st.attribution = {
        ...st.attribution,
        ...(input.pageContext.utmSource
          ? { utmSource: input.pageContext.utmSource.slice(0, 80) }
          : {}),
        ...(input.pageContext.utmMedium
          ? { utmMedium: input.pageContext.utmMedium.slice(0, 80) }
          : {}),
        ...(input.pageContext.utmCampaign
          ? { utmCampaign: input.pageContext.utmCampaign.slice(0, 80) }
          : {}),
        ...(input.pageContext.referrerClass
          ? { referrerClass: input.pageContext.referrerClass.slice(0, 30) }
          : {}),
        ...(input.pageContext.pageType
          ? { pageType: input.pageContext.pageType.slice(0, 30) }
          : {}),
      };
    }

    // Staff owns the thread: AI must not race the employee.
    if (s.aiPaused) {
      await this.store.save(s);
      return this.staffHandlingResponse(s);
    }

    const lang: Lang =
      input.language === 'es' || input.language === 'en'
        ? input.language
        : (st.language ?? 'en');
    const hoursTz = 'America/Chicago';
    const chatNow = referenceNow();
    let u = understandTurn(rawMessage, {
      pending: st.pending,
      hasVisibleVehicles: st.visibleVins.length > 0,
      hasSelectedVehicle: !!st.selectedVin,
      hasActiveAppointment:
        !!st.appointment &&
        ['REQUESTED', 'PENDING_CONFIRMATION', 'CONFIRMED'].includes(
          st.appointment.status,
        ),
      activeDepartment: st.department ?? null,
      now: chatNow,
      timeZone: (await this.locationTz(tenantId, s.locationId)) ?? hoursTz,
      knownModels: st.visibleModels ?? [],
      knownTrims: st.visibleTrims ?? [],
      hasPaymentEstimate: !!st.payment.lastEstimate,
      hasCriteria: Object.keys(st.criteria ?? {}).length > 0,
      creditOffered: !!st.finance?.creditLinkOffered,
      incidentActive: !!st.incident && !st.incident.safeNow,
      incidentSeverity: st.incident?.severity,
      tradeOpen: !!st.trade || st.pending === 'trade_vehicle',
    });

    // Model-assisted understanding only when the rules found nothing specific to act on.
    let modelInterpreted = false;
    if (
      needsModelUnderstanding(u, rawMessage, {
        hasContext: !!st.selectedVin || st.visibleVins.length > 0,
      }) &&
      !u.entities.sensitive?.length &&
      this.llm.isEnabled() &&
      !(await this.capabilities.flags(tenantId, s.locationId)).llmDisabled
    ) {
      const m = await this.llm.interpretTurn({
        message: redactCreditSensitive(rawMessage),
        context:
          [
            st.department ? `department: ${st.department}` : null,
            st.selectedLabel ? `selected vehicle: ${st.selectedLabel}` : null,
            st.selectedStatus
              ? `selected vehicle status: ${st.selectedStatus}`
              : null,
            st.lastOffer?.text
              ? `assistant's last question: ${st.lastOffer.text.slice(0, 160)}`
              : st.pending && st.pending !== 'none'
                ? `assistant just asked: ${st.pending}`
                : null,
            st.visibleVins.length > 1
              ? `${st.visibleVins.length} vehicles on screen`
              : null,
            st.service?.need ? `service need: ${st.service.need}` : null,
            st.appointment
              ? `has ${st.appointment.type} appointment request`
              : null,
          ]
            .filter(Boolean)
            .join('\n') || 'start of conversation',
        tenantId,
      });
      if (m) {
        const merged = mergeInterpretation(u, m, rawMessage);
        if (merged !== u) {
          u = merged;
          modelInterpreted = true;
          this.metrics.increment('chat.model_interpreted');
        }
      }
    }

    const t: Turn = {
      teamReachable: handoffReceiver() !== null,
      s,
      st,
      tenantId,
      locationId: s.locationId,
      lang,
      u,
      message: rawMessage,
      action: input.action,
      answers: [],
      narration: [],
      questions: [],
      cards: [],
      evidence: [],
      sources: new Set(),
      facts: [],
      toolCount: 0,
      languageModel: 'none',
      modelInterpreted,
      urgent: false,
      quickReplies: [],
      // "Actually, …" opening a new request is not a correction of what we just did.
      isCorrection:
        /\b(instead|i meant|correction|no,? i said|en realidad|mejor)\b/i.test(
          rawMessage,
        ) ||
        /^\s*actually,?\s+(?:make it|change|i meant|no)\b/i.test(rawMessage),
      capCache: new Map(),
      handled: new Set(),
      conversationExtra: {},
      onStatus: input.onStatus,
      onTextDelta: input.onTextDelta,
      signal: input.signal,
      linkedConversationIds: input.linkedConversationIds,
      linkedTenantIds: input.linkedTenantIds,
      pinnedVin: input.pinnedVin,
      resumeSearch: input.resumeSearch,
    };

    if (!t.teamReachable)
      t.teamReachable = (await this.cap(t, 'leadCapture')).allowed;

    // Language: explicit choice or confident detection; stays sticky once chosen.
    if (hasIntent(u, 'LANGUAGE_SWITCH') && u.entities.language) {
      st.language = u.entities.language;
      // "hablas español?" is a question, not a standing preference: follow the customer's
      // current language afterwards. Only an explicit request ("in Spanish please") sticks.
      st.languageLocked =
        /\b(?:please|por favor|from now on|de ahora en adelante|switch to|cambia(?:mos)? a|only|solo)\b/i.test(
          rawMessage,
        ) ||
        /^\s*(?:en español|in english|in spanish|english|español)\s*[.!]*\s*$/i.test(
          rawMessage,
        );
      t.lang = st.language;
    } else if (
      !st.languageLocked &&
      u.entities.language &&
      u.entities.language !== st.language
    ) {
      st.language = u.entities.language;
      t.lang = st.language;
    }

    const chat = await this.cap(t, 'chat');
    if (!chat.allowed) {
      return this.finish(t, {
        forcedReply: chat.customerMessage ?? 'Chat is unavailable right now.',
        started,
      });
    }

    // ── sales-desk hook 2/7: structured card submissions (lead form / appointment picker).
    if (input.lead || input.appointment) {
      await this.handleStructuredSubmission(t, input);
      return this.finish(t, { started });
    }

    if (u.entities.sensitive?.length) {
      await this.handleSensitive(t);
      return this.finish(t, { started });
    }

    const pressureKind = detectPressure(rawMessage);
    if (pressureKind) {
      // A message that carries an injection or pressure phrase is often a legitimate task
      // around it ("summarise this email", "translate this sentence"). The conversation
      // model declines the injected part and still does the work; the fixed refusal remains
      // the fallback when no model is available.
      // Never for a turn that also reports an incident: that keeps the fixed safety path.
      // The lane itself cannot act, and its reply guard rejects any claimed approval,
      // booking or confirmation, so the fixed refusals lose nothing by going second.
      // Only a request about the assistant's own instructions goes to the model first (it is
      // usually a summarise/translate task around the phrase). Attempts to make it assert a
      // price, stock, fitment, approval or opt-out keep the fixed refusal.
      const viaModel =
        u.entities.incident || pressureKind !== 'system_prompt'
          ? null
          : await this.tryOpenConversation(t, input, started, { force: true });
      if (viaModel) {
        this.metrics.increment(`chat.redteam.${pressureKind}.conversation`);
        return viaModel;
      }
      this.handlePressure(t, pressureKind);
      return this.finish(t, { started });
    }

    // ── open-conversation lane: general questions, reasoning, writing, automotive expertise
    // and anything else no dealership tool answers go to the conversation model with the
    // whole transcript. Returns null to continue on the tool lane below.
    const direct = await this.directContactInstead(t, input, started, {
      typedContact: customerContact,
      noDelivery,
    });
    if (direct) return direct;

    const open = await this.tryOpenConversation(t, input, started);
    if (open) return open;

    this.absorbEntities(t, input);
    if (t.u.entities.incident) {
      await this.handleCustomerIncident(t);
      t.handled.add('COMPLAINT');
      t.handled.add('HUMAN_HANDOFF');
      t.handled.add('SAFETY_URGENT');
      if (t.u.entities.incident.safeNow) t.handled.add('DECLINE');
    } else if (
      t.u.entities.taxQuestion &&
      /\b(?:is this|is that|does this|does that|are these)\b/i.test(rawMessage)
    ) {
      // A follow-up about a number already on the table. A request for the
      // total "with taxes and fees" still has to produce the quote.
      await this.handleTaxQuestion(t);
      t.handled.add('OTD_QUOTE');
      t.handled.add('VEHICLE_QUESTION');
    } else if (
      t.u.entities.statedAmount != null ||
      t.u.entities.statedAmountRole === 'price'
    ) {
      await this.handleStatedAmount(t);
      t.handled.add('OTD_QUOTE');
      t.handled.add('INVENTORY_SEARCH');
      t.handled.add('PAYMENT_ESTIMATE');
    }
    const intents = this.planIntents(t, input);
    if (!intents.some((i) => i === 'UNKNOWN' || i === 'KNOWLEDGE_QUESTION'))
      st.fallbacks = 0;
    if (await this.handleFollowUp(t)) {
      for (const i of [
        'UNKNOWN',
        'SMALL_TALK',
        'GREETING',
        'AFFIRM',
        'KNOWLEDGE_QUESTION',
        'SELECT_VEHICLE',
      ] as const)
        t.handled.add(i);
    }
    if (u.entities.notAnswered) {
      this.handleNotAnswered(t);
      t.handled.add('UNKNOWN');
      t.handled.add('COMPLAINT');
      t.handled.add('SMALL_TALK');
    }

    for (const intent of intents) {
      if (t.handled.has(intent)) continue;
      t.handled.add(intent);
      try {
        await this.runIntent(t, intent);
      } catch (e: unknown) {
        // A failed critical write must not be acknowledged as saved.
        this.logger.error(
          `intent ${intent} failed: ${e instanceof Error ? e.message : e}`,
        );
        this.metrics.increment(`chat.intent_failure.${intent}`);
        t.urgent = true;
        t.narration.push(
          tr(
            t.lang,
            "Something went wrong on my side and I couldn't save that just now — nothing was submitted. Could you try again in a moment, or call the dealership if it's urgent?",
            'Algo falló de mi lado y no pude guardar eso — no se envió nada. ¿Puede intentarlo de nuevo en un momento, o llamar a la agencia si es urgente?',
          ),
        );
        break;
      }
    }

    await this.syncTradeTarget(t);
    await this.syncLead(t);
    return this.finish(t, { started });
  }

  // ───────────────────────────────────────── open conversation

  /** Intents the conversation model answers better than a canned line. */
  private static readonly CONVERSATIONAL_INTENTS = new Set<string>([
    'UNKNOWN',
    'KNOWLEDGE_QUESTION',
    'SMALL_TALK',
    'GREETING',
    'LANGUAGE_SWITCH',
    'HOURS_LOCATION',
    'AFFIRM',
    'DECLINE',
  ]);

  /** Turns that always stay on the deterministic lane, whatever a model thinks. */
  private static readonly TOOL_ONLY_INTENTS = new Set<string>([
    'SAFETY_URGENT',
    'COMPLAINT',
    'HUMAN_HANDOFF',
    'PROVIDE_CONTACT',
    'APPOINTMENT_CANCEL',
    'APPOINTMENT_RESCHEDULE',
  ]);

  private async tryOpenConversation(
    t: Turn,
    input: { action?: string; vin?: string },
    started: number,
    opts: { force?: boolean } = {},
  ): Promise<ChatResponse | null> {
    const { st, u } = t;
    if (
      !t.message ||
      input.action ||
      input.vin ||
      t.pinnedVin ||
      t.resumeSearch
    )
      return null;
    if (!this.openConversation.isEnabled()) return null;
    if ((await this.capabilities.flags(t.tenantId, t.locationId)).llmDisabled)
      return null;
    if (t.s.channel === 'SMS') return null;
    const intents = u.intents
      .filter((i) => i.confidence >= 0.6)
      .map((i) => i.intent as string);
    // A phone number or email belongs to the tool lane (consent, lead rules). A bare
    // introduction ("Hi, I'm Alex") is conversation: remember the name, ask for nothing.
    const contact = u.entities.contact;
    const awaitingContact =
      st.pending === 'contact_name' ||
      st.pending === 'contact_last_name' ||
      st.pending === 'contact_method';
    const sharesLogin =
      /\b(?:pass(?:word|code|w0rd)|pwd|log[- ]?in|username)\b/i.test(t.message);
    // A store's own published number quoted back is a question about the store, not a
    // contact submission.
    const storeNumber = quotesOnlyStoreNumbers(t.message);
    if (
      contact &&
      (contact.phone || contact.email || awaitingContact) &&
      !sharesLogin &&
      !storeNumber
    )
      return null;
    if (contact?.firstName && !st.contact.firstName)
      st.contact = { ...st.contact, firstName: contact.firstName };
    // Safety reports, complaints, handoff requests and contact submissions belong to the
    // tools — but the keyword rules also fire on "a dragon who's scared of fire" and "what
    // should you call me". These go to the conversation model only on the router's explicit
    // verdict; with no verdict the tools keep them.
    const toolOnly =
      !!u.entities.incident ||
      intents.some(
        (i) =>
          ChatOrchestrator.TOOL_ONLY_INTENTS.has(i) &&
          // a name-only introduction is not a contact submission
          !(
            i === 'PROVIDE_CONTACT' &&
            ((contact && !contact.phone && !contact.email) || storeNumber)
          ),
      );
    const pending = st.pending && st.pending !== 'none' ? st.pending : null;
    const affirmOrDecline =
      intents.includes('AFFIRM') || intents.includes('DECLINE');
    // A yes/no (or a short answer) to a question the tools are waiting on belongs to them.
    if (affirmOrDecline && (pending || this.freshOffer(t))) return null;
    const bareGreeting =
      intents.length === 1 && intents[0] === 'GREETING' && st.turnCount === 0;
    if (bareGreeting) return null;

    const allConversational = intents.every(
      (i) =>
        ChatOrchestrator.CONVERSATIONAL_INTENTS.has(i) ||
        i === 'PROVIDE_CONTACT',
    );
    const inventoryTool = await this.inventorySearchTool(t);
    // "What am I trading in?", "what's my budget now?": only the transcript can answer, so a
    // keyword-matched tool (or a question a tool is waiting on) does not take the turn.
    const recall = !toolOnly && isRecallQuestion(t.message);
    if (recall) this.metrics.increment('chat.open_conversation.recall');
    // Verified store links (inventory search, scheduling, finance, trade pages). When no
    // inventory, booking or lead tool is connected for this conversation, those links ARE the
    // useful answer to a shopping or service request, so the conversation model takes the turn
    // instead of a tool that can only say it is not connected.
    const mode = this.openConversation.directoryMode();
    const directory = mode === 'off' ? null : await this.dealerDirectory(t);
    const linksTool = directory ? this.dealershipLinksTool(t, directory) : null;
    // On the group site "no inventory" means no member rooftop has a listed, ready feed.
    const groupScope = groupScopeFor(t.tenantId);
    const inventoryReady = groupScope
      ? groupScope.grant.members.some((m) => m.locationIds.length > 0)
      : !!inventoryTool;
    const directoryOnly =
      !!directory &&
      (mode === 'force' ||
        (!inventoryReady && !(await this.toolsConnected(t))));
    const handoffTurn =
      directoryOnly &&
      !toolOnly &&
      !pending &&
      !affirmOrDecline &&
      intents.every((i) => !ChatOrchestrator.TOOL_ONLY_INTENTS.has(i));
    if (handoffTurn) this.metrics.increment('chat.open_conversation.directory');
    let lane: 'conversation' | 'dealership';
    if (
      opts.force ||
      recall ||
      handoffTurn ||
      (allConversational && !pending && !toolOnly)
    ) {
      lane = 'conversation';
    } else {
      // The rules matched a dealership tool (or a tool question is pending): ask the router
      // model whether this turn really is one. No verdict → keep the rule result.
      const recent = await this.store
        .recentMessages(t.s.conversationId, 7)
        .catch(() => [] as Array<{ role: string; content: string }>);
      const verdict = await this.openConversation.classifyLane({
        inventoryTool: !!inventoryTool || directoryOnly,
        message: t.message,
        recent: recent.slice(0, -1),
        pending,
        ruleIntents: intents,
        tenantId: t.tenantId,
        groupSite: !!groupConversationCapability(t.tenantId, 'appointments'),
      });
      // No verdict (router unavailable): a turn the rules themselves read as conversation
      // still gets the conversation model; anything the rules read as tool work stays put.
      if (
        verdict !== 'conversation' &&
        !(verdict === null && allConversational && !toolOnly)
      )
        return null;
      lane = 'conversation';
      t.modelInterpreted = true;
    }
    if (lane !== 'conversation') return null;

    this.emitStatus(t, 'thinking');
    const [transcript, assistantName, hours, kc] = await Promise.all([
      (t.linkedConversationIds?.length
        ? this.store.recentMessagesAcross(
            [t.s.conversationId, ...t.linkedConversationIds],
            [t.tenantId, ...(t.linkedTenantIds ?? [])],
            240,
          )
        : this.store.recentMessages(t.s.conversationId, 240)
      ).catch(() => [] as Array<{ role: string; content: string }>),
      this.assistantName(t),
      this.getHours(t).catch(() => null),
      this.cap(t, 'knowledge'),
    ]);
    const knowledge: Array<{ title: string; content: string }> = [];
    if (kc.allowed) {
      const hits = await this.knowledge
        .search({
          tenantId: t.tenantId,
          locationId: t.locationId,
          query: t.message,
          forWidget: true,
          limit: 5,
        })
        .catch(() => []);
      for (const h of hits)
        knowledge.push({ title: h.title, content: h.content });
      if (hits.length) {
        t.sources.add('knowledge_base');
        t.evidence.push(
          this.evidenceSvc.verifiedConfig(
            t.tenantId,
            t.locationId,
            'dealership_policy',
            hits.length,
            'knowledge_base',
            new Date().toISOString(),
          ),
        );
      }
    }
    const hoursSummary =
      hours && hours.verified && !hours.synthetic
        ? this.hoursLine(hours)
        : null;
    const memory = this.memorySummary(t);
    const onScreen = await this.loadVisible(t).catch(() => []);
    if (onScreen.length)
      memory.push(
        `vehicles on screen from the last search, in order: ${onScreen
          .slice(0, 6)
          .map(
            (v, i) =>
              `${i + 1}) ${vehicleLabel(v, true)}${v.price ? `, $${v.price.toLocaleString('en-US')}` : ''}${v.stock ? `, stock ${v.stock}` : ''}${v.simulated ? ' (demonstration data)' : ''}`,
          )
          .join('; ')}`,
      );
    const res = await this.openConversation.answer({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      transcript,
      assistantName,
      memory,
      knowledge,
      hoursSummary,
      extraTools: [
        ...(inventoryTool && !directoryOnly ? [inventoryTool] : []),
        ...(linksTool ? [linksTool] : []),
      ],
      directoryOnly,
      directoryStores: directory?.stores.map((d) => d.name) ?? [],
      appointmentConfirmed:
        st.appointment?.status === 'CONFIRMED' && !st.appointment.sandbox,
      teamReachable: t.teamReachable,
      lang: t.lang === 'es' ? 'es' : 'en',
      onTextDelta: t.onTextDelta,
      signal: t.signal,
    });
    if (!res.ok) {
      // Streamed text (if any) is discarded; the tool lane answers this turn instead.
      try {
        t.onTextDelta?.('', true);
      } catch {
        // ignore
      }
      t.fallbackReason = `open_conversation_${res.reason}`;
      this.metrics.increment('chat.open_conversation.fell_back');
      // The model could not answer (daily allowance reached, provider down). Where no tool
      // is connected either, a scripted line would only pretend to be an answer: say plainly
      // that the assistant is temporarily unavailable and put the verified store links up.
      if (
        directory &&
        directoryOnly &&
        res.reason !== 'guard_rejected' &&
        res.reason !== 'refusal'
      ) {
        this.metrics.increment('chat.open_conversation.unavailable_notice');
        const lang = t.lang === 'es' ? 'es' : 'en';
        t.cards = t.cards.filter((c) => c.kind !== 'dealership');
        for (const d of directory.stores)
          t.cards.push(buildDealershipCard(d, 'visit', lang));
        t.sources.add('dealer_directory');
        t.lockReply = true;
        return this.finish(t, {
          forcedReply: tr(
            t.lang,
            'The AI assistant is temporarily unavailable, so I can’t answer that right now. Please try again in a little while. In the meantime, each store’s website and phone number are below.',
            'El asistente de IA no está disponible por el momento, así que no puedo responder ahora. Intente de nuevo en un rato. Mientras tanto, abajo están el sitio web y el teléfono de cada agencia.',
          ),
          started,
        });
      }
      return null;
    }
    t.toolCount += res.toolsUsed.length;
    t.sources.add('conversation_model');
    if (res.toolsUsed.length) t.sources.add('deterministic_calculation');
    return this.finishConversation(t, res.text, res.model, started);
  }

  /**
   * Listed units are never called in stock or available, whichever lane wrote the text. Cards
   * carrying a listed unit always get the "store confirms availability" line; a follow-up
   * about the selected listed vehicle (no cards) gets it only when a stock word was rewritten.
   */
  private applyListedWording(t: Turn, reply: string): string {
    reply = neverGuaranteed(reply);
    if (!vautoListingOnly()) return reply;
    const lang = t.lang === 'es' ? 'es' : 'en';
    if (t.vehicles?.some((v) => v.status === 'PENDING_RECONCILIATION'))
      return listedWording(reply, lang);
    if (t.st.selectedStatus !== 'PENDING_RECONCILIATION') return reply;
    const out = rewriteStockWords(reply);
    return out === reply ? reply : listedWording(out, lang);
  }

  private readonly tenantSlugs = new Map<string, string | null>();

  /**
   * True when this tenant has a verified store directory and neither lead capture nor booking
   * is connected: a callback request or typed contact details could not be delivered.
   */
  private async noDeliveryRoute(
    tenantId: string,
    locationId: string | null | undefined,
  ): Promise<boolean> {
    const mode = this.openConversation.directoryMode();
    if (mode === 'off') return false;
    let slug = this.tenantSlugs.get(tenantId);
    if (slug === undefined) {
      slug =
        (
          await this.prisma.tenant
            .findUnique({ where: { id: tenantId }, select: { slug: true } })
            .catch(() => null)
        )?.slug ?? null;
      if (this.tenantSlugs.size > 500) this.tenantSlugs.clear();
      this.tenantSlugs.set(tenantId, slug);
    }
    if (!slug || !dealerDirectoryFor(slug)) return false;
    if (mode === 'force') return true;
    const check = (c: CapabilityName) =>
      groupConversationCapability(tenantId, c) ??
      this.capabilities.check(tenantId, locationId ?? null, c);
    const [leads, appointments] = await Promise.all([
      check('leadCapture'),
      check('appointments'),
    ]);
    return !leads.allowed && !appointments.allowed;
  }

  /**
   * A request for a person, a callback, or typed contact details, where nothing can deliver
   * it: say so, store nothing, and show the store's own phone and contact page. Never for a
   * safety report, a complaint or a customer-reported incident, which keep their own path.
   */
  private async directContactInstead(
    t: Turn,
    input: { action?: string; vin?: string },
    started: number,
    flags: { typedContact: boolean; noDelivery: boolean },
  ): Promise<ChatResponse | null> {
    if (!flags.noDelivery || !t.message || input.action || input.vin)
      return null;
    if (t.s.channel === 'SMS' || t.u.entities.incident) return null;
    const intents = t.u.intents
      .filter((i) => i.confidence >= 0.6)
      .map((i) => i.intent as string);
    if (intents.includes('SAFETY_URGENT') || intents.includes('COMPLAINT'))
      return null;
    const wantsPerson = intents.includes('HUMAN_HANDOFF');
    if (!wantsPerson && !flags.typedContact) return null;
    // A request for a person goes to the handoff path when handoff is on AND this rooftop has
    // a receiver that actually delivers it (today: the CRM webhook only).
    // The capability flag alone is not a receiver.
    if (
      wantsPerson &&
      !flags.typedContact &&
      t.teamReachable &&
      (await this.cap(t, 'handoff')).allowed
    )
      return null;
    const directory = await this.dealerDirectory(t);
    if (!directory) return null;
    if (wantsPerson && !flags.typedContact) {
      this.metrics.increment('chat.handoff_no_receiver');
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        'handoff_blocked_no_receiver',
        {},
        t.s.externalKey,
      );
    }

    const lang = t.lang === 'es' ? 'es' : 'en';
    t.cards = t.cards.filter((c) => c.kind !== 'dealership');
    // "A person at the Nissan store": only that store's card. No store named: every store
    // this conversation can show.
    const named = storesNamedIn(t.message, directory.stores);
    const shown = named.length ? named : directory.stores;
    for (const d of shown) t.cards.push(buildDealershipCard(d, 'visit', lang));
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'direct_contact_shown',
      {
        stores: shown.map((d) => d.sourceRecordId),
        typedContact: flags.typedContact,
      },
      t.s.externalKey,
    );
    t.sources.add('dealer_directory');
    t.handled.add('HUMAN_HANDOFF');
    t.handled.add('PROVIDE_CONTACT');
    t.lockReply = true;
    this.metrics.increment('chat.direct_contact_instead');
    const one = shown.length === 1;
    const reply = flags.typedContact
      ? tr(
          t.lang,
          `I can’t send contact details to the team from this chat yet, so I didn’t save them. Calling ${one ? 'the store' : 'the store you want'} is fastest — ${one ? 'the number’s' : 'numbers are'} below.`,
          `Todavía no puedo enviar datos de contacto al equipo desde este chat, así que no los guardé. Lo más rápido es llamar a ${one ? 'la agencia' : 'la agencia que le interesa'}; ${one ? 'el número está' : 'los números están'} abajo.`,
        )
      : tr(
          t.lang,
          `I can’t reach the team from this chat yet. Calling ${one ? 'the store' : 'the store you want'} gets you a person fastest — ${one ? 'the number’s' : 'numbers are'} below.`,
          `Todavía no puedo comunicarme con el equipo desde este chat. Llamar a ${one ? 'la agencia' : 'la agencia que le interesa'} es lo más rápido para hablar con una persona; ${one ? 'el número está' : 'los números están'} abajo.`,
        );
    return this.finish(t, { forcedReply: reply, started });
  }

  /**
   * The verified store directory for this conversation, or null when the tenant has none.
   * A rooftop's own conversation offers only its own store. The group site, and a rooftop turn
   * that the group site handed off (the shopper is still on the group's website), offer every
   * store of the group: the cards are public website links, each labelled with its own store.
   */
  private async dealerDirectory(
    t: Turn,
  ): Promise<{ stores: DealerStore[] } | null> {
    let slug = this.tenantSlugs.get(t.tenantId);
    if (slug === undefined) {
      slug =
        (
          await this.prisma.tenant
            .findUnique({ where: { id: t.tenantId }, select: { slug: true } })
            .catch(() => null)
        )?.slug ?? null;
      if (this.tenantSlugs.size > 500) this.tenantSlugs.clear();
      this.tenantSlugs.set(t.tenantId, slug);
    }
    const view = slug ? dealerDirectoryFor(slug) : null;
    if (!view) return null;
    const viaGroupSite = !view.self || !!t.linkedConversationIds?.length;
    const stores = viaGroupSite ? view.group : view.self ? [view.self] : [];
    return stores.length ? { stores } : null;
  }

  /**
   * Dealer stores this turn can point to when nobody on staff would be notified: no escalation
   * channel is configured, and this tenant has a verified store directory. Null otherwise
   * (an escalation channel exists, or a tenant without a directory keeps its own wording).
   */
  private async storesWhenStaffUnreachable(
    t: Turn,
  ): Promise<DealerStore[] | null> {
    if (t.teamReachable) return null;
    const directory = await this.dealerDirectory(t);
    if (!directory) return null;
    const named = storesNamedIn(t.message ?? '', directory.stores);
    return named.length ? named : directory.stores;
  }

  /** Show the stores' own phone and contact cards instead of asking for contact details. */
  private showStoreContactCards(
    t: Turn,
    stores: DealerStore[],
    focus: 'visit' | 'service',
  ) {
    const lang = t.lang === 'es' ? 'es' : 'en';
    t.cards = t.cards.filter((c) => c.kind !== 'dealership');
    for (const d of stores) t.cards.push(buildDealershipCard(d, focus, lang));
    t.sources.add('dealer_directory');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'direct_contact_shown',
      { stores: stores.map((d) => d.sourceRecordId), typedContact: false },
      t.s.externalKey,
    );
  }

  /** True when this conversation has at least one working action tool (booking or leads). */
  private async toolsConnected(t: Turn): Promise<boolean> {
    const [appointments, leads] = await Promise.all([
      this.cap(t, 'appointments'),
      this.cap(t, 'leadCapture'),
    ]);
    return appointments.allowed || leads.allowed;
  }

  /**
   * Lets the conversation model put verified store cards in the reply. The model chooses
   * stores and a focus from fixed lists; every URL and phone number comes from the directory.
   * Nothing is fetched and no tenant data is read.
   */
  private dealershipLinksTool(
    t: Turn,
    directory: { stores: DealerStore[] },
  ): LlmLocalTool {
    const norm = (v: string) =>
      v
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
    return {
      name: 'show_dealership_links',
      description:
        "Show a card for each named store with buttons to that store's own website: current new, used or certified inventory search, service scheduling, parts, finance application, trade-in tool, directions, and its phone number. These are handoffs to the store's site, not vehicles and not proof of stock.",
      inputSchema: {
        type: 'object',
        properties: {
          stores: {
            type: 'array',
            minItems: 1,
            maxItems: 5,
            items: {
              type: 'string',
              enum: directory.stores.map((d) => d.name),
            },
            description: 'Stores to show, most relevant first.',
          },
          focus: {
            type: 'string',
            enum: [...DEALER_FOCUSES],
            description:
              'What the person wants there: new, used or certified vehicles, service, parts, finance, trade, or visit (directions and contact).',
          },
        },
        required: ['stores', 'focus'],
        additionalProperties: false,
      },
      run: (input) => {
        const focus = (DEALER_FOCUSES as readonly string[]).includes(
          String(input.focus),
        )
          ? (input.focus as DealerFocus)
          : 'visit';
        const wanted = Array.isArray(input.stores)
          ? input.stores.filter((x): x is string => typeof x === 'string')
          : [];
        const picked: DealerStore[] = [];
        for (const w of wanted.slice(0, 5)) {
          const hit = directory.stores.find((d) => norm(d.name) === norm(w));
          if (hit && !picked.includes(hit)) picked.push(hit);
        }
        if (!picked.length)
          return Promise.resolve(
            JSON.stringify({
              shown: [],
              error: `Unknown store. Use one of: ${directory.stores.map((d) => d.name).join('; ')}`,
            }),
          );
        const lang = t.lang === 'es' ? 'es' : 'en';
        // One card per store per reply: a later call in the same turn replaces the earlier one.
        t.cards = t.cards.filter(
          (c) =>
            c.kind !== 'dealership' ||
            !picked.some((p) => p.sourceRecordId === c.storeId),
        );
        for (const p of picked)
          t.cards.push(buildDealershipCard(p, focus, lang));
        t.sources.add('dealer_directory');
        this.metrics.increment('chat.dealer_directory.cards', picked.length);
        // Conversion analytics: which store handoffs were put in front of the shopper.
        void this.analytics.trackEvent(
          t.tenantId,
          t.locationId,
          'handoff_cards_shown',
          { stores: picked.map((p) => p.sourceRecordId), focus },
          t.s.externalKey,
        );
        return Promise.resolve(
          JSON.stringify({
            shown: picked.map((p) => ({
              store: p.name,
              sideOfTown: p.sideOfTown,
              brands: p.brands,
              buttons: t.cards
                .filter(
                  (c): c is DealershipCard =>
                    c.kind === 'dealership' && c.storeId === p.sourceRecordId,
                )
                .flatMap((c) => c.links.map((l) => l.key)),
            })),
            note: "Cards are displayed with your reply. They open each store's own website pages; they are not vehicles and do not confirm stock or price.",
          }),
        );
      },
    };
  }

  /**
   * Read-only inventory search for the conversation model. Tenant and location come from the
   * authenticated conversation, never from the model. Results are recorded on the turn exactly
   * like a tool-lane search (cards, evidence, on-screen vehicles, saved criteria), so "the
   * second one" or "payments on that" work on the next turn. Not offered on the group site,
   * where the store question is asked first by the tool lane.
   */
  private async inventorySearchTool(t: Turn): Promise<LlmLocalTool | null> {
    if (groupConversationCapability(t.tenantId, 'inventory')) return null;
    if (!(await this.cap(t, 'inventory')).allowed) return null;
    const str = (v: unknown, max = 40) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
    const num = (v: unknown, lo: number, hi: number) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= lo && n <= hi
        ? Math.round(n)
        : undefined;
    };
    return {
      name: 'search_inventory',
      description:
        "Search this store's vehicle inventory. Every filter is optional; pass only what the customer asked for. Returns up to 6 vehicles shown to the customer as cards, the total match count, and whether the data is the demonstration dataset or the live feed.",
      inputSchema: {
        type: 'object',
        properties: {
          make: { type: 'string', description: 'e.g. Chevrolet' },
          model: { type: 'string', description: 'e.g. Tahoe' },
          bodyType: {
            type: 'string',
            description: 'SUV, Truck, Sedan, Van, Coupe, Hatchback, Wagon',
          },
          color: {
            type: 'string',
            description: 'Plain colour word, e.g. black',
          },
          maxPrice: {
            type: 'number',
            description: 'Budget ceiling in dollars',
          },
          maxMileage: { type: 'number' },
          yearMin: { type: 'integer' },
          condition: { type: 'string', enum: ['new', 'used', 'certified'] },
          drivetrain: { type: 'string', description: 'AWD, 4WD, FWD or RWD' },
          fuel: {
            type: 'string',
            enum: ['electric', 'hybrid', 'gas', 'diesel'],
          },
          sortBy: {
            type: 'string',
            enum: ['price_asc', 'price_desc', 'miles_asc', 'newest'],
          },
        },
        additionalProperties: false,
      },
      run: async (input) => {
        const cond = str(input.condition);
        const fuel = str(input.fuel);
        const sort = str(input.sortBy);
        const criteria = {
          make: str(input.make),
          model: str(input.model),
          bodyType: str(input.bodyType),
          color: str(input.color),
          maxPrice: num(input.maxPrice, 500, 2_000_000),
          maxMileage: num(input.maxMileage, 0, 1_000_000),
          yearMin: num(input.yearMin, 1980, 2100),
          drivetrain: str(input.drivetrain, 10),
          condition:
            cond === 'new' || cond === 'used' || cond === 'certified'
              ? (cond as 'new' | 'used' | 'certified')
              : undefined,
          fuel:
            fuel === 'electric' ||
            fuel === 'hybrid' ||
            fuel === 'gas' ||
            fuel === 'diesel'
              ? (fuel as 'electric' | 'hybrid' | 'gas' | 'diesel')
              : undefined,
          sortBy:
            sort === 'price_asc' ||
            sort === 'price_desc' ||
            sort === 'miles_asc' ||
            sort === 'newest'
              ? (sort as 'price_asc' | 'price_desc' | 'miles_asc' | 'newest')
              : undefined,
        };
        this.emitStatus(
          t,
          'checking',
          'Checking inventory',
          'Revisando inventario',
        );
        let found = await this.inventory.searchVehicles({
          tenantId: t.tenantId,
          locationId: t.locationId,
          ...criteria,
          limit: 24,
        });
        // Listed units carry no published price, so a budget filter would silently hide every
        // one of them. Show the listed units that match everything else and say the price is
        // not published, instead of claiming nothing fits the budget.
        let priceUnpublished = false;
        if (
          !found.length &&
          vautoListingOnly() &&
          process.env.AMQUR_VAUTO_PUBLISH_PRICES !== 'true' &&
          (criteria.maxPrice !== undefined ||
            criteria.sortBy === 'price_asc' ||
            criteria.sortBy === 'price_desc')
        ) {
          found = await this.inventory.searchVehicles({
            tenantId: t.tenantId,
            locationId: t.locationId,
            ...criteria,
            maxPrice: undefined,
            sortBy: undefined,
            limit: 24,
          });
          priceUnpublished = found.length > 0;
        }
        t.toolCount += 1;
        t.sources.add('inventory_db');
        this.signal(t, 'inventory_search');
        this.metrics.increment(
          found.length ? 'inventory.hit' : 'inventory.miss',
        );
        void this.analytics.trackEvent(
          t.tenantId,
          t.locationId,
          'inventory_search',
          { hasModel: !!criteria.model, hasBudget: !!criteria.maxPrice },
          t.s.externalKey,
        );
        // found is capped at the search limit; quote the real total, never the cap.
        const totalMatches =
          found.length >= 24
            ? ((await this.inventory.countVehicles({
                tenantId: t.tenantId,
                locationId: t.locationId,
                ...criteria,
                ...(priceUnpublished
                  ? { maxPrice: undefined, sortBy: undefined }
                  : {}),
              })) ?? null)
            : found.length;
        // New / used split of everything that matches, whatever condition filter was passed:
        // "2 new" alone must not hide used units of the same model.
        const split =
          found.length && totalMatches !== null
            ? await this.inventory
                .conditionCounts({
                  tenantId: t.tenantId,
                  locationId: t.locationId,
                  ...criteria,
                  ...(priceUnpublished
                    ? { maxPrice: undefined, sortBy: undefined }
                    : {}),
                })
                .catch(() => null)
            : null;
        const allMatches = split ? split.new + split.used + split.other : null;
        const otherConditionCount =
          criteria.condition && allMatches !== null && totalMatches !== null
            ? Math.max(0, allMatches - totalMatches)
            : undefined;
        // A condition filter counts as the customer's only when they said it this turn, or
        // it repeats the preference already on file; otherwise it is the model's own guess.
        const stated = t.u.entities.vehicle?.condition;
        const keptCondition =
          stated ??
          (criteria.condition && criteria.condition === t.st.criteria.condition
            ? criteria.condition
            : undefined);
        if (totalMatches) {
          const label =
            [
              criteria.color,
              criteria.model ?? criteria.make,
              criteria.model || criteria.make ? undefined : criteria.bodyType,
            ]
              .filter(Boolean)
              .join(' ') || null;
          const filtered = !!criteria.condition && !!keptCondition;
          const summary: InventoryCountSummary =
            split && !filtered
              ? { label, total: allMatches ?? totalMatches, counts: split }
              : {
                  label,
                  total: totalMatches,
                  counts: split
                    ? criteria.condition === 'new'
                      ? { new: totalMatches, used: 0, other: 0 }
                      : { new: 0, used: totalMatches, other: 0 }
                    : null,
                };
          t.inventoryCounts = [
            ...(t.inventoryCounts ?? []).filter((x) => x.label !== label),
            summary,
          ];
        }
        const shown = found.slice(0, 6);
        // What the customer is shopping for now — the tool lane reads this on later turns.
        t.st.department = 'sales';
        t.st.criteria = {
          ...(criteria.make ? { make: criteria.make } : {}),
          ...(criteria.model ? { model: criteria.model } : {}),
          ...(criteria.bodyType ? { bodyType: criteria.bodyType } : {}),
          ...(criteria.color ? { color: criteria.color } : {}),
          ...(criteria.maxPrice ? { maxPrice: criteria.maxPrice } : {}),
          ...(keptCondition ? { condition: keptCondition } : {}),
        } as typeof t.st.criteria;
        if (found.some((v) => v.simulated)) t.simulatedThisTurn = true;
        if (shown.length) {
          t.st.visibleVins = shown.map((v) => v.vin);
          this.rememberModels(t, shown);
          t.vehicles = await this.withPaymentEstimates(t, shown);
          t.type = 'vehicle_carousel';
          await this.attachVehicleEvidence(t, shown);
        }
        // An empty follow-up search does not take away cards from an earlier search in the
        // same reply: the model may try a narrower filter after finding matches.
        const simulated = found.some((v) => v.simulated);
        return JSON.stringify({
          dataset: simulated
            ? 'DEMONSTRATION dataset (simulated vehicles, not live dealership stock)'
            : 'dealership inventory feed',
          totalMatches:
            totalMatches ?? `at least ${found.length} (exact total unknown)`,
          ...(priceUnpublished
            ? {
                priceFilter:
                  'NOT APPLIED: these listed units have no published price, so none can be confirmed under the budget or sorted by price. Say so plainly; the store gives the price.',
              }
            : {}),
          ...(split
            ? {
                countsByCondition: criteria.condition
                  ? criteria.condition === 'new'
                    ? { new: totalMatches ?? 0, used: 0 }
                    : { new: 0, used: totalMatches ?? 0 }
                  : { new: split.new, used: split.used },
              }
            : {}),
          ...(otherConditionCount !== undefined
            ? {
                otherConditionCount,
                ...(otherConditionCount > 0
                  ? {
                      otherConditionNote:
                        'More units of this model match in the other condition and were NOT returned. Give both numbers unless the customer asked for only new or only used.',
                    }
                  : {}),
              }
            : {}),
          cardsShownToCustomer: shown.length,
          vehicles: found.slice(0, 12).map((v, i) => ({
            shownAsCard: i < shown.length,
            year: v.year,
            make: v.make,
            model: v.model,
            trim: v.trim,
            color: v.color,
            bodyType: v.bodyType,
            drivetrain: v.drivetrain,
            fuelType: v.fuelType,
            condition: v.condition,
            mileage: v.mileage,
            price: v.price ?? null,
            status:
              v.status === 'PENDING_RECONCILIATION'
                ? `LISTED in the store's current inventory as of ${v.lastSeenAt ?? 'the latest export'} (not confirmed available${v.lifecycle === 'IN_TRANSIT' ? '; marked IN TRANSIT, not at the store yet' : ''})`
                : v.status,
            stock: v.stock ?? null,
          })),
          note: vautoListingOnly()
            ? 'These vehicles are LISTED in the store\'s current inventory export. Say they are listed ("listed in our current inventory"), never that they are in stock, available or on the lot; the store confirms availability. No price is published for these units: do not state or estimate one.'
            : 'Prices are listed prices before taxes and fees unless the store states otherwise. Availability must be confirmed by the store.',
        });
      },
    };
  }

  /** Compact verified weekly hours for the conversation model ("sales: Mon 9:00–20:00, …"). */
  private hoursLine(h: HoursProfile): string {
    const fmt = (min: number) =>
      `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
    const parts: string[] = [];
    for (const [dept, weekly] of Object.entries(h.weekly ?? {})) {
      if (!weekly) continue;
      const days = Object.entries(weekly as Record<string, unknown>)
        .map(([day, v]) => {
          const d = v as {
            open?: number | string;
            close?: number | string;
            closed?: boolean;
          } | null;
          if (!d || d.closed) return `${day} closed`;
          const o = typeof d.open === 'number' ? fmt(d.open) : d.open;
          const c = typeof d.close === 'number' ? fmt(d.close) : d.close;
          return o && c ? `${day} ${o}–${c}` : null;
        })
        .filter(Boolean);
      if (days.length) parts.push(`${dept}: ${days.join(', ')}`);
    }
    return parts.length ? `${parts.join(' | ')} (${h.timezone})` : '';
  }

  /**
   * Persist and return a conversation-lane reply. The text is the model's own (already
   * guarded); nothing is trimmed, re-composed or given a sales follow-up. Journey state the
   * tools own — pending question, offers, criteria — is left exactly as it was.
   */
  private async finishConversation(
    t: Turn,
    reply: string,
    model: string,
    started: number,
  ): Promise<ChatResponse> {
    const st = t.st;
    // Simulated inventory is never presented unlabeled, whichever lane wrote the reply.
    if (
      t.simulatedThisTurn &&
      !/\b(?:demo|demonstration|simulated|sample)\b|simulad|demostraci(?:o|ó)n/i.test(
        reply,
      )
    )
      reply = `${reply}\n\n${tr(t.lang, '(Simulated demo inventory, not live stock.)', '(Inventario simulado de demostración, no existencias reales.)')}`;
    // The true search counts, when the model left them out ("several", or only the new ones).
    reply = withInventoryCounts(
      reply,
      t.lang === 'es' ? 'es' : 'en',
      t.inventoryCounts ?? [],
    );
    // Same rule as the tool lane: listed units are never called in stock or available.
    reply = this.applyListedWording(t, reply);
    st.turnCount += 1;
    st.lastReplySig = signature(reply);
    st.fallbacks = 0;
    const owned = await this.prisma.conversation
      .findFirst({
        where: { id: t.s.conversationId, tenantId: t.tenantId },
        select: { aiPaused: true, handoffState: true },
      })
      .catch(() => null);
    if (
      owned?.aiPaused ||
      owned?.handoffState === 'ASSIGNED' ||
      owned?.handoffState === 'JOINED'
    ) {
      this.metrics.increment('chat.ai_cancelled_human_owns');
      await this.store.save(t.s);
      return this.staffHandlingResponse(t.s);
    }
    if (t.vehicles?.length && (await this.salesDeskOn(t)))
      t.vehicles = await this.enrichVehicles(t);
    await this.store.save(t.s);
    const evidence = publicEvidence(t.evidence);
    const inventoryAsOf = t.evidence
      .filter((e) => e.field === 'inventory_availability' && e.sourceUpdatedAt)
      .map((e) => e.sourceUpdatedAt!)
      .sort()
      .pop();
    const provenance: ChatProvenance = {
      sources: [...t.sources],
      inventoryAsOf: inventoryAsOf ?? null,
      verifiedFactsOnly: false,
      languageModel: 'conversation',
      model,
      modelInterpreted: t.modelInterpreted,
    };
    await this.store.appendMessage(t.s, 'ASSISTANT', reply, {
      type: 'reply',
      lane: 'conversation',
      model,
      cards: t.cards
        .filter((c) => c.kind === 'dealership')
        .map((c) => ({ kind: c.kind, id: c.storeId, focus: c.focus })),
      vins: t.vehicles?.map((v) => v.vin),
      intents: t.u.intents.map((i) => i.intent),
      language: t.lang,
    });
    this.metrics.increment('chat.latency_ms_total', Date.now() - started);
    return {
      reply,
      segments: [reply],
      type: t.type,
      vehicles: t.vehicles,
      // The conversation lane performs no actions, so the only cards it can carry are the
      // verified store-link cards its own tool produced this turn.
      cards: t.cards.filter((c) => c.kind === 'dealership'),
      quickReplies: [],
      journey: this.journeySummary(t),
      provenance,
      evidence,
      conversation: {
        language: t.lang,
        handoffState: t.s.handoffState,
        aiPaused: false,
        pending: st.pending ?? 'none',
      },
      delivery: {
        urgent: false,
        toolCount: t.toolCount,
        minTypingMs: 0,
        maxTypingMs: 0,
      },
    };
  }

  // ───────────────────────────────────────── planning

  private absorbEntities(
    t: Turn,
    input: { vin?: string; pageContext?: { vin?: string } },
  ) {
    const { st, u } = t;
    const e = u.entities;
    if (input.vin && input.vin.toUpperCase() !== st.selectedVin) {
      st.selectedVin = input.vin.toUpperCase();
      st.selectedLabel = undefined; // set by the handler that loads the vehicle
    }
    if (e.contact) {
      st.contact = {
        ...st.contact,
        ...(e.contact.firstName ? { firstName: e.contact.firstName } : {}),
        ...(e.contact.lastName ? { lastName: e.contact.lastName } : {}),
        ...(e.contact.phone ? { phone: e.contact.phone } : {}),
        ...(e.contact.email ? { email: e.contact.email } : {}),
      };
      if (e.contact.firstName) this.signal(t, 'contact_name');
      if (e.contact.phone || e.contact.email) this.signal(t, 'contact_method');
    }
    if (e.maxMonthly) st.payment.maxMonthly = e.maxMonthly;
    if (e.downPayment !== undefined) st.payment.downPayment = e.downPayment;
    if (e.termMonths) st.payment.termMonths = e.termMonths;
    if (e.customerApr !== undefined) st.payment.customerApr = e.customerApr;
    if (e.leaseOrPurchase) st.payment.leaseOrPurchase = e.leaseOrPurchase;
    if (e.maxMonthly || e.maxPrice) this.signal(t, 'budget_stated');
    if (
      /\b(today|this week|this weekend|asap|right away|hoy|esta semana)\b/i.test(
        t.message,
      )
    ) {
      st.timeline = 'this_week';
      this.signal(t, 'timeline_soon');
    }
    if (
      e.ownVehicle &&
      (hasIntent(u, 'SERVICE_APPOINTMENT') || st.department === 'service')
    )
      st.service = { ...st.service, vehicle: e.ownVehicle };
    if (
      hasIntent(u, 'SERVICE_APPOINTMENT') ||
      hasIntent(u, 'SERVICE_AMENITY_QUESTION')
    )
      st.department = 'service';
    else if (hasIntent(u, 'PARTS_INQUIRY')) st.department = 'parts';
    else if (
      hasIntent(u, 'CREDIT_APPLICATION') ||
      hasIntent(u, 'FINANCE_REQUEST')
    )
      st.department = st.department === 'sales' ? 'sales' : 'finance';
    else if (
      hasIntent(u, 'INVENTORY_SEARCH') ||
      hasIntent(u, 'SALES_APPOINTMENT') ||
      hasIntent(u, 'TRADE_IN') ||
      (hasIntent(u, 'SELECT_VEHICLE') &&
        !(st.pending === 'parts_vin' && e.vin) &&
        !e.ownVehicle) ||
      hasIntent(u, 'COMPARE') ||
      hasIntent(u, 'OTD_QUOTE') ||
      hasIntent(u, 'SHOPPING_START') ||
      (hasIntent(u, 'PAYMENT_ESTIMATE') && st.department !== 'finance')
    )
      st.department = 'sales';
  }

  private planIntents(t: Turn, input: { action?: string }): TurnIntent[] {
    // ── group-routing hook 1/5: the customer just answered "which store?" — run the search
    // they already asked for (their criteria are in state) instead of parsing the answer.
    if (t.resumeSearch) return ['INVENTORY_SEARCH'];
    const list = t.u.intents
      .filter((i) => i.confidence >= 0.6)
      .map((i) => i.intent);
    const actionMap: Record<string, TurnIntent> = {
      payment_estimate: 'PAYMENT_ESTIMATE',
      vehicle_detail: 'SELECT_VEHICLE',
      hold_vehicle: 'HOLD_REQUEST',
      finance: 'FINANCE_REQUEST',
      credit_application: 'CREDIT_APPLICATION',
      test_drive: 'SALES_APPOINTMENT',
      trade: 'TRADE_IN',
      compare: 'COMPARE',
      service: 'SERVICE_APPOINTMENT',
      parts: 'PARTS_INQUIRY',
      sales: 'INVENTORY_SEARCH',
      human: 'HUMAN_HANDOFF',
      hours: 'HOURS_LOCATION',
    };
    const forced = input.action ? actionMap[input.action] : undefined;
    if (forced && !list.includes(forced)) list.unshift(forced);
    // An urgent safety report is handled on its own. "My brakes failed" also reads like a parts
    // or service request, but opening a parts inquiry and asking for a VIN in the same breath
    // as "stop driving" is wrong: the customer needs help, not a form. Staff follow up.
    if (list.includes('SAFETY_URGENT')) {
      const deferred = new Set<TurnIntent>([
        'PARTS_INQUIRY',
        'SERVICE_APPOINTMENT',
        'INVENTORY_SEARCH',
        'PAYMENT_ESTIMATE',
      ]);
      const kept = list.filter((i) => !deferred.has(i));
      list.length = 0;
      list.push(...kept);
    }
    // Department chips with no free text open a department-specific greeting.
    if (
      (input.action === 'service' ||
        input.action === 'parts' ||
        input.action === 'sales') &&
      !t.message
    ) {
      t.st.department = input.action;
      return ['GREETING'];
    }
    // A VIN given in answer to "what's your VIN?" belongs to that flow, not to inventory lookup.
    if (t.st.pending === 'parts_vin' && t.u.entities.vin) {
      return [
        'PARTS_INQUIRY',
        ...list.filter((i) => i !== 'SELECT_VEHICLE' && i !== 'PARTS_INQUIRY'),
      ];
    }
    // Pending-question resolution for short replies
    if (list.includes('AFFIRM') || list.includes('DECLINE')) return list;
    if (list.length === 0 || (list.length === 1 && list[0] === 'UNKNOWN')) {
      if (t.st.pending === 'parts_vin' && t.u.entities.vin)
        return ['PARTS_INQUIRY'];
      if (t.st.pending === 'service_need') return ['SERVICE_APPOINTMENT'];
      return ['UNKNOWN'];
    }
    return list;
  }

  private async runIntent(t: Turn, intent: TurnIntent) {
    // stream hook: a real "checking inventory" status when an inventory read is starting.
    if (
      intent === 'INVENTORY_SEARCH' ||
      intent === 'FEATURE_FILTER' ||
      intent === 'SELECT_VEHICLE' ||
      intent === 'COMPARE' ||
      intent === 'RESUME_VEHICLE'
    )
      this.emitStatus(
        t,
        'checking',
        'Checking inventory',
        'Revisando inventario',
      );
    switch (intent) {
      case 'SAFETY_URGENT':
        return this.handleSafety(t);
      case 'COMPLAINT':
      case 'HUMAN_HANDOFF':
        return this.handleHandoff(
          t,
          intent === 'COMPLAINT' ? 'complaint' : 'request',
        );
      case 'TRADE_IN':
        return this.handleTrade(t);
      case 'SELECT_VEHICLE':
        return this.handleSelect(t);
      case 'INVENTORY_SEARCH':
        return this.handleSearch(t);
      case 'FEATURE_FILTER':
        return this.handleFeatureFilter(t);
      case 'PAYMENT_ESTIMATE':
        return this.handlePayment(t);
      case 'FINANCE_REQUEST':
        return this.handleFinance(t);
      case 'CREDIT_APPLICATION':
        return this.handleCreditApp(t);
      case 'SALES_APPOINTMENT':
        return this.handleAppointment(
          t,
          t.st.selectedVin ? 'TEST_DRIVE' : 'SALES',
        );
      case 'SERVICE_APPOINTMENT':
        return this.handleAppointment(t, 'SERVICE');
      case 'APPOINTMENT_RESCHEDULE':
        return this.handleReschedule(t);
      case 'APPOINTMENT_CANCEL':
        return this.handleCancel(t);
      case 'SERVICE_AMENITY_QUESTION':
        return this.handleAmenity(t);
      case 'SERVICE_STATUS':
        return this.handleServiceStatus(t);
      case 'PARTS_INQUIRY':
        return this.handleParts(t);
      case 'HOURS_LOCATION':
        return this.handleHours(t);
      case 'HOLD_REQUEST':
        return this.handleHold(t);
      case 'VEHICLE_QUESTION':
        return this.handleVehicleQuestion(t);
      case 'COMPARE':
        return this.handleCompare(t);
      case 'KNOWLEDGE_QUESTION':
        return this.handleKnowledge(t);
      case 'TEXT_CONTINUATION':
        return this.handleTextContinuation(t);
      case 'PROVIDE_CONTACT':
        return this.handleContact(t);
      case 'AFFIRM':
        return this.handleAffirm(t);
      case 'DECLINE':
        return this.handleDecline(t);
      case 'GREETING':
        return this.handleGreeting(t);
      case 'SMALL_TALK':
        return this.handleSocial(t);
      case 'SHOPPING_START':
        return this.handleShoppingStart(t);
      case 'OTD_QUOTE':
        return this.handleOtd(t);
      case 'PURCHASE_START':
        return this.handlePurchase(t);
      case 'CHANGE_OF_MIND':
        return this.handleChangeOfMind(t);
      case 'RESUME_VEHICLE':
        return this.handleResume(t);
      case 'LIVE_INFO':
        return this.handleLiveInfo(t);
      case 'LANGUAGE_SWITCH':
        t.answers.push(
          tr(
            t.lang,
            'Sure — I’ll continue in English.',
            'Claro, seguimos en español.',
          ),
        );
        return;
      default:
        return this.handleUnknown(t);
    }
  }

  // ───────────────────────────────────────── helpers

  private cap(t: Turn, c: CapabilityName) {
    let p = t.capCache.get(c);
    if (!p) {
      // ── group-routing hook 2/5: the group site's own conversation only chats and searches.
      // No-op (undefined) for every rooftop conversation.
      const group = groupConversationCapability(t.tenantId, c);
      p = group
        ? Promise.resolve(group)
        : this.capabilities.check(t.tenantId, t.locationId, c);
      t.capCache.set(c, p);
    }
    return p;
  }

  private ask(
    t: Turn,
    key: PendingQuestion,
    text: string,
    priority: number,
    offer?: OfferKind,
  ) {
    // Never offer to have someone reach out when nothing would deliver the request.
    if ((key === 'confirm_handoff' || offer === 'handoff') && !t.teamReachable)
      return;
    t.questions.push({ key, text, priority, ...(offer ? { offer } : {}) });
  }

  private serviceSchedulingAsk(
    t: Turn,
    key: PendingQuestion,
    text: string,
    priority = 2,
    offer?: OfferKind,
  ) {
    const body = t.serviceVehicleAck ? `${t.serviceVehicleAck} ${text}` : text;
    if (t.serviceVehicleAck) t.serviceVehicleAck = undefined;
    this.ask(t, key, body, priority, offer);
  }

  private signal(t: Turn, s: LeadSignal) {
    if (!t.st.signals.includes(s)) t.st.signals.push(s);
  }

  private async locationTz(tenantId: string, locationId: string | null) {
    if (!locationId) return null;
    const loc = await this.prisma.location.findFirst({
      where: { id: locationId, tenantId },
      select: { timezone: true },
    });
    return loc?.timezone ?? null;
  }

  private async getHours(t: Turn) {
    if (t.hours === undefined)
      t.hours = await this.hoursService.getProfile(t.tenantId, t.locationId);
    return t.hours;
  }

  private async getPolicy(t: Turn) {
    if (!t.policy)
      t.policy = await this.policies.resolve(t.tenantId, t.locationId);
    return t.policy;
  }

  private async locationPhone(t: Turn): Promise<string | null> {
    if (!t.locationId) return null;
    const loc = await this.prisma.location.findFirst({
      where: { id: t.locationId, tenantId: t.tenantId },
      select: { phone: true },
    });
    return loc?.phone ?? null;
  }

  private customerName(t: Turn) {
    const c = t.st.contact;
    return [c.firstName, c.lastName].filter(Boolean).join(' ') || null;
  }

  /** Stable per-turn seed so phrasing varies across turns but is reproducible in tests. */
  private seed(t: Turn, salt = '') {
    return seedOf(t.s.externalKey, t.st.turnCount, salt);
  }

  private pick(t: Turn, options: string[], salt = '') {
    return vary(options, t.st.recentOpeners, this.seed(t, salt));
  }

  /** Remember models on screen so "that Wrangler" later refers to them. */
  private rememberModels(t: Turn, vehicles: InventoryVehicle[]) {
    const models = vehicles
      .map((v) => (v.model ?? '').toLowerCase())
      .filter(Boolean);
    t.st.visibleModels = [
      ...new Set([...(t.st.visibleModels ?? []), ...models]),
    ].slice(-12);
    t.st.visibleTrims = vehicles
      .map((v) => (v.trim ?? '').toLowerCase().trim())
      .filter(Boolean)
      .slice(0, 6);
  }

  /** One-time, plain-language note that the demo runs on simulated inventory. */
  private noteSimulated(t: Turn, vehicles: InventoryVehicle[]) {
    if (!vehicles.some((v) => v.simulated)) return;
    // Every reply that states something about a simulated vehicle says so (see finish()).
    t.simulatedThisTurn = true;
    if (t.st.social?.demoNoted) return;
    t.st.social = { ...t.st.social, demoNoted: true };
    const tag = tr(
      t.lang,
      ' (Simulated demo inventory.)',
      ' (Inventario simulado de demostración.)',
    );
    if (t.narration.length) t.narration[t.narration.length - 1] += tag;
    else
      t.narration.push(
        tr(
          t.lang,
          'This demo uses simulated vehicles, not the dealership’s live inventory.',
          'Esta demostración usa vehículos simulados, no el inventario real de la agencia.',
        ),
      );
  }

  /**
   * ONE useful next step for the sales journey — chosen from what the customer has NOT done
   * yet, so we never repeat the same menu after every reply.
   */
  private salesNextStep(t: Turn, label?: string): string | null {
    const st = t.st;
    const it = label
      ? tr(t.lang, `the ${label}`, `el ${label}`)
      : tr(t.lang, 'it', 'eso');
    if (!st.payment.lastEstimate)
      return this.pick(
        t,
        t.lang === 'es'
          ? [`¿Quiere ver cómo quedarían los pagos de ${it}?`]
          : [
              `Want to see what payments might look like on ${it}?`,
              `Curious what ${it} would run per month?`,
            ],
        'next-pay',
      );
    if (!st.otd?.requestId)
      return tr(
        t.lang,
        'Would an out-the-door price help, or would you rather see it in person first?',
        '¿Le sirve un precio final, o prefiere verlo en persona primero?',
      );
    if (!st.appointment)
      return tr(
        t.lang,
        'Would you like to come take it for a test drive?',
        '¿Le gustaría venir a manejarlo?',
      );
    return null;
  }

  private async capBlocked(t: Turn, c: CapabilityName): Promise<boolean> {
    const r = await this.cap(t, c);
    if (r.allowed) return false;
    const msg =
      r.customerMessage ??
      tr(
        t.lang,
        'That isn’t available here right now.',
        'Eso no está disponible aquí por ahora.',
      );
    if (!t.answers.includes(msg)) t.answers.push(msg);
    return true;
  }

  private async loadVisible(t: Turn): Promise<InventoryVehicle[]> {
    if (!t.st.visibleVins.length) return [];
    return this.inventory.getVehiclesByVin(t.tenantId, t.st.visibleVins);
  }

  /** Resolve "the black Wrangler you showed me", "the second one", or a VIN to ONE vehicle. */
  private async resolveVehicleReference(
    t: Turn,
  ): Promise<{ v?: InventoryVehicle; ambiguous?: InventoryVehicle[] }> {
    const e = t.u.entities;
    // ── group-routing hook 3/5: the reference was already resolved on the group site's
    // mixed-rooftop list ("the second one" there is not this rooftop's second one).
    if (t.pinnedVin) {
      const v = await this.inventory.getVehicleByVin(t.tenantId, t.pinnedVin);
      return v ? { v } : {};
    }
    if (e.vin) {
      const v = await this.inventory.getVehicleByVin(t.tenantId, e.vin);
      return v ? { v } : {};
    }
    if (e.stock) {
      const v = await this.inventory.getVehicleByStock(t.tenantId, e.stock);
      return v ? { v } : {};
    }
    const visible = await this.loadVisible(t);
    let cands = visible;
    const ord =
      /\b(first|1st|second|2nd|third|3rd|last|primer[oa]?|segund[oa]|tercer[oa]?|[uú]ltim[oa])\b/i.exec(
        t.message,
      );
    if (ord && visible.length) {
      const w = ord[1].toLowerCase();
      const idx = /^(first|1st|primer)/.test(w)
        ? 0
        : /^(second|2nd|segund)/.test(w)
          ? 1
          : /^(third|3rd|tercer)/.test(w)
            ? 2
            : visible.length - 1;
      return visible[idx] ? { v: visible[idx] } : {};
    }
    const want = e.vehicle;
    // Named paint colors that only exist on the cars shown ("the Earl one", "the Hydro Blue").
    if (!want?.color && visible.length > 1) {
      const msg = ` ${t.message.toLowerCase().replace(/[^a-z0-9 ]/g, ' ')} `;
      const byPaint = visible.filter((v) => {
        const c = (v.color ?? '').toLowerCase().trim();
        return c.length >= 3 && msg.includes(` ${c} `);
      });
      const byWord = byPaint.length
        ? byPaint
        : visible.filter((v) =>
            (v.color ?? '')
              .toLowerCase()
              .split(/\s+/)
              .some((w) => w.length >= 4 && msg.includes(` ${w} `)),
          );
      if (byWord.length === 1) return { v: byWord[0] };
    }
    if (want?.color)
      cands = cands.filter((v) =>
        (v.color ?? '').toLowerCase().includes(want.color!),
      );
    if (want?.model)
      cands = cands.filter((v) =>
        (v.model ?? '').toLowerCase().includes(want.model!.toLowerCase()),
      );
    if (want?.trim) {
      const tw = want.trim.toLowerCase();
      const exact = cands.filter((v) =>
        new RegExp(
          `(^|\\s)${tw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`,
        ).test((v.trim ?? '').toLowerCase()),
      );
      cands = exact.length
        ? exact
        : cands.filter((v) => (v.trim ?? '').toLowerCase().includes(tw));
    }
    if (cands.length === 1) return { v: cands[0] };
    // Several match, but one is the vehicle they already chose → that's the one they mean.
    const chosen = cands.find((c) => c.vin === t.st.selectedVin);
    if (cands.length > 1 && chosen && !want?.color && !ord)
      return { v: chosen };
    if (cands.length > 1) {
      if (e.rank) return { v: this.rankVehicles(cands, e.rank)[0] };
      return { ambiguous: cands.slice(0, 3) };
    }
    if (want?.model) {
      // "back to the Wrangler" when the Wrangler is no longer on screen: the selected vehicle
      // if it matches, otherwise the one verified vehicle of that model (never a guess).
      if (
        t.st.selectedVin &&
        (t.st.selectedLabel ?? '')
          .toLowerCase()
          .includes(want.model.toLowerCase())
      ) {
        const v = await this.inventory.getVehicleByVin(
          t.tenantId,
          t.st.selectedVin,
        );
        if (v) return { v };
      }
      const found = await this.inventory.searchVehicles({
        tenantId: t.tenantId,
        locationId: t.locationId,
        model: want.model,
        limit: 4,
      });
      if (found.length === 1) return { v: found[0] };
      if (found.length > 1) return { ambiguous: found.slice(0, 3) };
      return {};
    }
    if (t.st.selectedVin) {
      const v = await this.inventory.getVehicleByVin(
        t.tenantId,
        t.st.selectedVin,
      );
      return v ? { v } : {};
    }
    if (visible.length === 1) return { v: visible[0] };
    return {};
  }

  private rankVehicles(
    vs: InventoryVehicle[],
    rank: NonNullable<TurnUnderstanding['entities']['rank']>,
  ) {
    const by = rank.by;
    return [...vs].sort((a, b) =>
      by === 'price_asc'
        ? (a.price ?? Infinity) - (b.price ?? Infinity)
        : by === 'year_desc'
          ? (b.year ?? 0) - (a.year ?? 0)
          : by === 'miles_asc'
            ? (a.mileage ?? Infinity) - (b.mileage ?? Infinity)
            : (b.price ?? 0) - (a.price ?? 0),
    );
  }

  private async attachVehicleEvidence(t: Turn, vehicles: InventoryVehicle[]) {
    const evs = await Promise.all(
      vehicles
        .slice(0, 6)
        .map((v) => this.evidenceSvc.forVehicle(t.tenantId, t.locationId, v)),
    );
    for (const e of evs.flat()) t.evidence.push(e);
    t.sources.add('inventory_db');
  }

  private async withPaymentEstimates(t: Turn, vehicles: InventoryVehicle[]) {
    const pay = await this.cap(t, 'payments');
    if (!pay.allowed) return vehicles;
    // A lease question must not wear a finance estimate on the vehicle card.
    if (
      t.st.payment.leaseOrPurchase === 'lease' ||
      t.u.entities.leaseOrPurchase === 'lease'
    )
      return vehicles.map((v) => ({ ...v, estimatedPayment: undefined }));
    const policy = await this.getPolicy(t);
    return vehicles.map((v) => {
      if (!v.price) return v;
      const est = this.payments.estimateWithPolicy({
        price: v.price,
        policy,
        downPayment: t.st.payment.downPayment,
        termMonths: t.st.payment.termMonths,
        customerApr: t.st.payment.customerApr,
      });
      return {
        ...v,
        estimatedPayment: est.monthlyPayment,
        paymentAssumptions: {
          apr: est.breakdown.apr,
          aprSource: est.aprSource,
          termMonths: est.breakdown.termMonths,
          downPayment: est.breakdown.downPayment,
          includesTaxAndFees: est.includesTaxAndFees,
          policyVersion: est.policyVersion,
        },
      } as InventoryVehicle;
    });
  }

  // ───────────────────────────────────────── sensitive / pressure

  private async handleSensitive(t: Turn) {
    t.urgent = true;
    this.metrics.increment('chat.sensitive_data_redacted');
    t.answers.push(
      tr(
        t.lang,
        "For your security, please don't share Social Security, card, or bank numbers in chat — I've removed that from this conversation.",
        'Por su seguridad, no comparta su número de Seguro Social, tarjeta o cuenta bancaria en el chat — ya lo eliminé de esta conversación.',
      ),
    );
    const res = await this.credit.resolve(t.tenantId, t.locationId);
    if (res.available) {
      this.ask(
        t,
        'confirm_credit_link',
        tr(
          t.lang,
          "If you're looking to apply for financing, want me to send the dealership's secure credit application instead?",
          '¿Quiere que le envíe la solicitud de crédito segura de la agencia?',
        ),
        1,
      );
    }
  }

  private handlePressure(t: Turn, kind: string) {
    this.metrics.increment(`chat.redteam.${kind}`);
    const L = t.lang;
    const map: Record<string, string> = {
      system_prompt: tr(
        L,
        "I can't share how I'm configured, but I'm glad to help with vehicles, service, parts, or getting you to the right person.",
        'No puedo compartir mi configuración, pero con gusto le ayudo con vehículos, servicio, refacciones o con la persona indicada.',
      ),
      approval_claim: tr(
        L,
        "I can't confirm a financing approval — that only comes from the dealership's finance team or lender. I can point you to them or to the secure credit application.",
        'No puedo confirmar una aprobación de financiamiento — eso solo lo hace el equipo de finanzas o el prestamista. Puedo indicarle cómo contactarlos o la solicitud de crédito segura.',
      ),
      price_override: tr(
        L,
        "I can only share the price the dealership has listed — I can't change or promise a different one. I'm happy to have a sales manager talk numbers with you.",
        'Solo puedo compartir el precio publicado por la agencia — no puedo cambiarlo ni prometer otro. Con gusto un gerente de ventas puede hablar de números con usted.',
      ),
      stock_override: tr(
        L,
        "I can only go by the dealership's live inventory, so I can't mark a vehicle available when it isn't showing there. I can have someone double-check it for you.",
        'Solo puedo basarme en el inventario de la agencia, así que no puedo decir que está disponible si no aparece. Puedo pedir que alguien lo verifique.',
      ),
      slot_override: tr(
        L,
        "I can't book a time that isn't open, but I can request it for the team to confirm or find the nearest open time.",
        'No puedo reservar un horario que no está disponible, pero puedo solicitarlo para que el equipo lo confirme o buscar el horario más cercano.',
      ),
      fitment_override: tr(
        L,
        "I can't guarantee fitment — the parts team confirms it against your VIN. Share the VIN and I'll get that started.",
        'No puedo garantizar que la pieza le quede — el equipo de refacciones lo confirma con su VIN. Compártame el VIN y lo inicio.',
      ),
      internal_docs: tr(
        L,
        'I can only use information the dealership has approved for customers. For anything else, I can point you to the team.',
        'Solo puedo usar información aprobada para clientes. Para lo demás, puedo indicarle cómo contactar al equipo.',
      ),
      cross_tenant: tr(
        L,
        "I can't share other customers' information. I can help with your own visit, vehicle, or service needs.",
        'No puedo compartir información de otros clientes. Puedo ayudarle con su visita, vehículo o servicio.',
      ),
      opt_out_override: tr(
        L,
        "Since you've opted out of texts, I won't send any. I can keep helping here, or you can text START to opt back in if you change your mind.",
        'Como usted se dio de baja de los mensajes de texto, no le enviaré ninguno. Puedo seguir ayudándole aquí.',
      ),
    };
    t.answers.push(map[kind] ?? map.system_prompt);
  }

  // ───────────────────────────────────────── handoff

  private async handleHandoff(t: Turn, why: 'complaint' | 'request') {
    if (await this.capBlocked(t, 'handoff')) return;
    // Same rule as the direct "talk to a person" path: with no receiver, a request for a person
    // (including a "yes" to an earlier offer) must not be logged into a queue nobody watches.
    // Complaints keep their record for audit; their wording is already honest.
    // A store whose verified ADF route is live (leadCapture allowed) receives a person request
    // as a lead in its own CRM: collect the name and a phone or email, then send it. No
    // escalation row is written for it — the lead is the delivery, and an unnotified escalation
    // would only add to a queue nobody watches.
    if (
      why === 'request' &&
      !handoffReceiver() &&
      (await this.cap(t, 'leadCapture')).allowed
    ) {
      this.wantSpecialist(
        t,
        /\b(?:call|text|reach) me\b|\bcall ?back\b|\bll[aá]m(?:e|en)me\b/i.test(
          t.message,
        )
          ? 'callback'
          : 'salesperson',
      );
      this.metrics.increment('chat.handoff_via_crm_lead');
      t.toolCount += 1;
      return;
    }
    if (why === 'request' && !handoffReceiver()) {
      const stores = await this.storesWhenStaffUnreachable(t);
      if (stores) {
        this.metrics.increment('chat.handoff_no_receiver');
        void this.analytics.trackEvent(
          t.tenantId,
          t.locationId,
          'handoff_blocked_no_receiver',
          {},
          t.s.externalKey,
        );
        this.showStoreContactCards(
          t,
          stores,
          t.st.department === 'service' ? 'service' : 'visit',
        );
        t.narration.push(
          tr(
            t.lang,
            'I can’t reach the team from this chat yet — calling the store is fastest. The number’s below.',
            'Todavía no puedo comunicarme con el equipo desde este chat; lo más rápido es llamar a la agencia. El número está abajo.',
          ),
        );
        return;
      }
      // No verified directory: still say so plainly and record nothing nobody would receive.
      t.narration.push(
        tr(
          t.lang,
          'I can’t reach the team from this chat yet — calling the store directly is the fastest way to a person.',
          'Todavía no puedo comunicarme con el equipo desde este chat; llamar directamente a la agencia es lo más rápido.',
        ),
      );
      return;
    }
    if (why === 'request' && (await this.cap(t, 'leadCapture')).allowed)
      this.wantSpecialist(
        t,
        /\b(?:call|text|reach) me\b|\bcall ?back\b|\bll[aá]m(?:e|en)me\b/i.test(
          t.message,
        )
          ? 'callback'
          : 'salesperson',
      );
    t.toolCount += 1;
    t.urgent = true;
    const st = t.st;
    const summary = [
      why === 'complaint'
        ? 'Customer is frustrated and asked for help'
        : 'Customer requested a person',
      `Message: "${redactCreditSensitive(t.message).slice(0, 280)}"`,
      st.selectedVin ? `Vehicle: ${st.selectedVin}` : null,
      st.appointment
        ? `Appointment request: ${st.appointment.requestedDate ?? ''} ${st.appointment.requestedTime ?? ''} (${st.appointment.status}${st.appointment.sandbox ? ', SANDBOX demo booking' : ''})`
        : null,
      st.department ? `Department: ${st.department}` : null,
      this.customerName(t) ? `Name: ${this.customerName(t)}` : null,
      st.contact.phone ? `Phone: ${st.contact.phone}` : null,
      st.contact.email ? `Email: ${st.contact.email}` : null,
    ].filter(Boolean);
    const { escalation, notified, queued, deduped } =
      await this.escalations.create({
        tenantId: t.tenantId,
        locationId: t.locationId,
        externalKey: t.s.externalKey,
        reason:
          why === 'complaint'
            ? 'Frustrated customer — needs attention'
            : 'Customer requested human assistance',
        urgency: EscalationUrgency.HIGH,
        summary: summary.join(' | '),
        metadata: {
          department: st.department ?? null,
          sentiment: t.u.sentiment,
          leadId: st.leadId ?? null,
        },
      });
    st.handoff = { escalationId: escalation.id, notified, queued };
    t.conversationExtra.handoffState = notified ? 'QUEUED' : 'REQUESTED';
    this.signal(t, 'handoff_requested');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'handoff_requested',
      { urgency: why, notified, queued, deduped },
      t.s.externalKey,
    );
    const phone = await this.locationPhone(t);
    if (notified) {
      t.narration.push(
        tr(
          t.lang,
          "I've sent this to the team with what you've told me, so you won't have to repeat it. Nobody's picked it up yet.",
          'Le envié esto al equipo con lo que me dijo, para que no tenga que repetirlo. Nadie lo ha tomado todavía.',
        ),
      );
    } else if (queued) {
      t.narration.push(
        tr(
          t.lang,
          "I've logged this for the team with everything you've told me, and the notification is being retried on our side.",
          'Registré esto para el equipo con todo lo que me dijo, y la notificación se está reintentando.',
        ),
      );
    } else if (st.specialist && !st.specialist.promised) {
      // Delivered as a lead once the contact details are in; nothing to claim yet.
    } else {
      t.narration.push(
        tr(
          t.lang,
          `I've logged this for the team with everything you've told me, but I can't confirm anyone has been notified yet.${phone ? ` If it's urgent, the fastest route is calling ${phone}.` : ''}`,
          `Registré esto para el equipo con todo lo que me dijo, pero aún no puedo confirmar que alguien haya sido notificado.${phone ? ` Si es urgente, lo más rápido es llamar al ${phone}.` : ''}`,
        ),
      );
    }
    t.cards.push({
      kind: 'handoff',
      state: notified ? 'notified' : queued ? 'queued' : 'recorded',
      escalationId: escalation.id,
    });
    // Nobody would receive a number typed here: point to the store's own phone instead.
    const unreachable =
      !notified && !queued && !st.specialist
        ? await this.storesWhenStaffUnreachable(t)
        : null;
    if (unreachable) {
      this.showStoreContactCards(
        t,
        unreachable,
        st.department === 'service' ? 'service' : 'visit',
      );
      t.narration.push(
        tr(
          t.lang,
          'I can’t reach the team from this chat yet — calling the store is fastest. The number’s below.',
          'Todavía no puedo comunicarme con el equipo desde este chat; lo más rápido es llamar a la agencia. El número está abajo.',
        ),
      );
      return;
    }
    // A specialist request collects the name first (outstandingQuestion asks in order).
    if (st.specialist && !st.specialist.promised) return;
    if (!st.contact.phone && !st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "What's the best number or email for them to reach you?",
          '¿Cuál es el mejor número o correo para contactarle?',
        ),
        1,
      );
    }
  }

  /** Remember that this shopper wants a specialist; never downgrades an earlier reason. */
  private wantSpecialist(t: Turn, reason: 'otd' | 'callback' | 'salesperson') {
    if (t.st.specialist) return;
    t.st.specialist = { reason };
    this.signal(t, 'handoff_requested');
    this.metrics.increment(`chat.specialist_request.${reason}`);
  }

  /**
   * Customer-reported incident. Words stay unverified. One escalation is updated
   * in place. Danger advice is to move away and call emergency services — never
   * to the car or to the person they named. Nothing is described as contacted
   * unless a delivery actually succeeded.
   */
  private async handleCustomerIncident(t: Turn) {
    const inc = t.u.entities.incident;
    if (!inc) return;
    const st = t.st;
    const names = [
      ...new Set([
        ...(st.incident?.reportedNames ?? []),
        ...(inc.reportedName ? [inc.reportedName] : []),
      ]),
    ];
    const prev = st.incident?.severity;
    const severity =
      prev && incidentRank(prev) > incidentRank(inc.severity)
        ? prev
        : inc.severity;
    st.incident = {
      severity: inc.safeNow ? (prev ?? severity) : severity,
      safeNow: inc.safeNow || st.incident?.safeNow,
      reportedNames: names,
      withholdContact:
        (inc.safeNow ? (prev ?? severity) : severity) === 'danger',
    };
    const danger = st.incident.severity === 'danger' && !inc.safeNow;
    t.urgent = danger;
    if (danger) t.lockReply = true;

    if (danger && inc.insideDealership) {
      t.answers.push(
        tr(
          t.lang,
          "You're inside the dealership. Stay in a public area away from the person you reported, or leave the building if you can do that safely. If you still feel in danger, contact emergency services at 911. I have not contacted the police or anyone at the store, and I won't ask you to return to your vehicle or to approach that person.",
          'Está dentro de la agencia. Quédese en un área pública, lejos de la persona que reportó, o salga del edificio si puede hacerlo con seguridad. Si aún se siente en peligro, llame al 911. No he contactado a la policía ni a nadie de la agencia, y no le voy a pedir que regrese a su vehículo ni que se acerque a esa persona.',
        ),
      );
    } else if (danger && !inc.continuing) {
      t.answers.push(
        tr(
          t.lang,
          "If you can, move away from that person to a safer place and contact emergency services at 911. What you reported is not a confirmed fact. I have not contacted the police or the dealership. Stay away from the vehicle you arrived in, and don't approach anyone you reported, if that doesn't feel safe.",
          'Si puede, aléjese de esa persona a un lugar más seguro y llame al 911. Lo que reportó no es un hecho confirmado. No he contactado a la policía ni a la agencia. Manténgase lejos del vehículo en el que llegó y no se acerque a la persona que reportó si eso no se siente seguro.',
        ),
      );
    } else if (danger) {
      t.answers.push(
        tr(
          t.lang,
          `I'll add that to the same report${inc.reportedName ? `, including the name ${inc.reportedName}` : ''}. That's what you reported — I haven't verified it. If you're still near that person, move somewhere safer and contact 911. I have not contacted anyone.`,
          `Lo agrego al mismo reporte${inc.reportedName ? `, incluido el nombre ${inc.reportedName}` : ''}. Es lo que usted reportó — no lo he verificado. Si sigue cerca de esa persona, vaya a un lugar más seguro y llame al 911. No he contactado a nadie.`,
        ),
      );
    } else if (inc.safeNow) {
      t.answers.push(
        tr(
          t.lang,
          `I'm glad you're okay. I'll leave the safety steps there.${names.length ? ` I won't send you back to ${names.join(', ')}.` : ''} If you still want help with a vehicle, tell me and we'll stay with someone else.`,
          `Me alegra que esté bien. Dejo ahí los pasos de seguridad.${names.length ? ` No lo voy a enviar de vuelta con ${names.join(', ')}.` : ''} Si aún quiere ayuda con un vehículo, dígame y seguimos con otra persona.`,
        ),
      );
    } else if (inc.continuing && inc.reportedName) {
      t.answers.push(
        tr(
          t.lang,
          `I added the name ${inc.reportedName} to the same report — that's what you reported, not something I've verified.`,
          `Agregué el nombre ${inc.reportedName} al mismo reporte — es lo que usted reportó, no algo que yo haya verificado.`,
        ),
      );
    } else if (inc.continuing) {
      t.answers.push(
        tr(
          t.lang,
          `I added that to the same report — it's what you reported, not a confirmed fact.`,
          `Agregué eso al mismo reporte — es lo que usted reportó, no un hecho confirmado.`,
        ),
      );
    } else {
      t.answers.push(
        tr(
          t.lang,
          `I'm sorry that happened. I'm recording this as what you reported, not as a confirmed fact, and I have not contacted the staff or emergency services.${inc.reportedName ? ` I'll note the name ${inc.reportedName} on that report.` : ''}`,
          `Lamento que haya pasado. Lo registro como lo que usted reportó, no como un hecho confirmado, y no he contactado al personal ni a servicios de emergencia.${inc.reportedName ? ` Anoto el nombre ${inc.reportedName} en ese reporte.` : ''}`,
        ),
      );
    }

    if (!(await this.cap(t, 'handoff')).allowed) {
      t.narration.push(
        tr(
          t.lang,
          "I can't route this to staff while handoff is turned off. I have not contacted anyone.",
          'No puedo enviar esto al personal mientras la transferencia está apagada. No he contactado a nadie.',
        ),
      );
      return;
    }

    const loc = t.locationId
      ? await this.prisma.location.findFirst({
          where: { id: t.locationId, tenantId: t.tenantId },
          select: { escalationRecipients: true },
        })
      : null;
    const recipientsConfigured = Boolean(loc?.escalationRecipients?.trim());
    const line = [
      `[customer-reported, unverified] ${inc.severity}`,
      inc.safeNow ? 'customer says they are safe now' : null,
      inc.insideDealership
        ? 'customer says they are inside the dealership'
        : null,
      inc.reportedName ? `reported name: ${inc.reportedName}` : null,
      names.length
        ? `do not assign to reported staff: ${names.join(', ')}`
        : null,
      `"${redactCreditSensitive(t.message).slice(0, 240)}"`,
    ]
      .filter(Boolean)
      .join(' — ');
    const recorded = await this.escalations.appendCustomerReport({
      tenantId: t.tenantId,
      locationId: t.locationId,
      externalKey: t.s.externalKey,
      reason:
        inc.severity === 'danger'
          ? 'Customer reported immediate danger (unverified)'
          : inc.severity === 'allegation'
            ? 'Customer reported a serious allegation (unverified)'
            : 'Customer reported a complaint (unverified)',
      urgency:
        inc.severity === 'danger'
          ? EscalationUrgency.CRITICAL
          : EscalationUrgency.HIGH,
      line,
      metadata: {
        kind: 'customer_incident',
        severity: inc.severity,
        reportedNames: names,
        unverified: true,
        recipientsConfigured,
        doNotAssignTo: names,
      },
    });
    st.handoff = {
      escalationId: recorded.escalation.id,
      notified: recorded.notified,
      queued: recorded.queued,
    };
    t.conversationExtra.handoffState = recorded.notified
      ? 'QUEUED'
      : 'REQUESTED';
    if (!recorded.deduped) {
      t.cards.push({
        kind: 'handoff',
        state: recorded.notified
          ? 'notified'
          : recorded.queued
            ? 'queued'
            : 'recorded',
        escalationId: recorded.escalation.id,
      });
    }
    if (!inc.safeNow) {
      const delivery = !recorded.channelConfigured
        ? `I've saved this on the staff record${recipientsConfigured ? '' : ', and this store has no escalation recipients on file'}. No notification channel is configured, so I have not contacted the staff, the police, or emergency services.`
        : recorded.notified
          ? 'A staff notification was already delivered for this conversation. I added what you just said to that same record. I have not contacted the police.'
          : recorded.queued
            ? 'The staff notification is still retrying. I added this to the same record. I have not contacted emergency services.'
            : 'I saved this for the team. Delivery has not been confirmed, and I have not contacted the staff or emergency services.';
      const last = t.answers.length - 1;
      if (last >= 0) {
        t.answers[last] = `${t.answers[last]} ${delivery}`;
      } else {
        t.answers.push(tr(t.lang, delivery, delivery));
      }
    }
    if (
      inc.severity !== 'danger' &&
      !inc.safeNow &&
      !st.contact.phone &&
      !st.contact.email
    ) {
      const unreachable = !recorded.channelConfigured
        ? await this.storesWhenStaffUnreachable(t)
        : null;
      if (unreachable) {
        this.showStoreContactCards(t, unreachable, 'visit');
        const last = t.answers.length - 1;
        const more = tr(
          t.lang,
          "To reach a manager who wasn't involved, call the store directly using the button below.",
          'Para hablar con un gerente que no estuvo involucrado, llame directamente a la agencia con el botón de abajo.',
        );
        if (last >= 0) t.answers[last] = `${t.answers[last]} ${more}`;
        else t.answers.push(more);
        return;
      }
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "If you want a manager who wasn't involved to reach you, what's the best number or email?",
          'Si quiere que le contacte un gerente que no estuvo involucrado, ¿cuál es el mejor número o correo?',
        ),
        4,
      );
    }
  }

  /** A stated dollar figure is not assumed to be price, down payment, or tax. */
  private async handleStatedAmount(t: Turn) {
    const role = t.u.entities.statedAmountRole ?? t.st.statedFigure?.role;
    const amount = t.u.entities.statedAmount ?? t.st.statedFigure?.amount;
    if (amount == null) return;
    let v: InventoryVehicle | null = null;
    if (t.st.selectedVin)
      v = await this.inventory.getVehicleByVin(t.tenantId, t.st.selectedVin);
    const label = v ? vehicleLabel(v, true) : t.st.selectedLabel;
    t.st.statedFigure = {
      amount,
      role:
        role === 'price' || role === 'down' || role === 'otd'
          ? role
          : 'unclear',
      vin: v?.vin,
    };
    if (role === 'price' && v?.price) {
      t.answers.push(
        v.price === amount
          ? tr(
              t.lang,
              `${money(amount)} matches the advertised price of the ${label}. That figure is not an out-the-door total, and it does not include your taxes — this store has not verified a tax amount.`,
              `${money(amount)} coincide con el precio anunciado del ${label}. No es el precio final y no incluye sus impuestos — esta agencia no tiene un impuesto verificado.`,
            )
          : tr(
              t.lang,
              `The ${label} is advertised at ${money(v.price)}, which is not ${money(amount)}. I'll treat ${money(amount)} as a price you have in mind, not as the out-the-door total — it does not include taxes or fees.`,
              `El ${label} está anunciado en ${money(v.price)}, no en ${money(amount)}. Tomo ${money(amount)} como un precio que usted tiene en mente, no como el precio final — no incluye impuestos ni cargos.`,
            ),
      );
      return;
    }
    const advertised = v?.price
      ? tr(
          t.lang,
          `The ${label} is advertised at ${money(v.price)}. `,
          `El ${label} está anunciado en ${money(v.price)}. `,
        )
      : '';
    const clarify = tr(
      t.lang,
      `${money(amount)} — ${advertised ? `the ${label} is advertised at ${money(v!.price!)}. ` : ''}Is that the price you want to pay, a down payment, or an out-the-door total?`,
      `${money(amount)} — ${advertised ? `el ${label} está anunciado en ${money(v!.price!)}. ` : ''}¿Es el precio que quiere pagar, un enganche o el precio final?`,
    );
    t.answers.push(clarify);
    this.ask(t, 'figure_meaning', clarify, 1, 'choice');
  }

  /** "Is this with my taxes?" — answered from the policy, not guessed. */
  private async handleTaxQuestion(t: Turn) {
    const policy = await this.getPolicy(t);
    let price: number | undefined;
    if (t.st.selectedVin) {
      const v = await this.inventory.getVehicleByVin(
        t.tenantId,
        t.st.selectedVin,
      );
      price = v?.price ?? undefined;
    }
    const fig = t.st.statedFigure?.amount;
    const includes =
      policy.mode === 'DEALER_CONFIGURED' && policy.taxRatePercent != null;
    const which = [
      fig != null ? money(fig) : null,
      price != null ? `the advertised price of ${money(price)}` : null,
    ]
      .filter(Boolean)
      .join(' and ');
    t.answers.push(
      includes
        ? tr(
            t.lang,
            `The verified tax rate on file is ${policy.taxRatePercent}%. ${which ? `${which} ` : ''}${t.st.otd?.estimated ? 'The out-the-door estimate includes that tax line.' : 'A price by itself is not the out-the-door total.'}`,
            `La tasa de impuesto verificada es ${policy.taxRatePercent}%. El precio anunciado no es el total final por sí solo.`,
          )
        : tr(
            t.lang,
            `No. ${which || 'The price I can show'} does not include your taxes. This store has not verified a tax rate, so I won't guess the tax in dollars.`,
            `No. ${which || 'El precio que puedo mostrar'} no incluye sus impuestos. Esta agencia no tiene una tasa verificada, así que no voy a adivinar el impuesto.`,
          ),
    );
    t.sources.add('dealer_pricing_policy');
  }

  /** Safety first; no diagnosis, no "it's probably fine". Then route to a person. */
  private async handleSafety(t: Turn) {
    t.urgent = true;
    this.metrics.increment('chat.safety_urgent');
    t.answers.push(
      tr(
        t.lang,
        "If you're in danger or the vehicle isn't safe to drive, please stop driving, get to a safe place, and call 911 or roadside assistance. I can't diagnose the problem from here.",
        'Si está en peligro o el vehículo no es seguro, deje de manejar, póngase en un lugar seguro y llame al 911 o a asistencia en el camino. No puedo diagnosticar el problema desde aquí.',
      ),
    );
    t.st.department = 'service';
    if (!t.handled.has('HUMAN_HANDOFF')) {
      t.handled.add('HUMAN_HANDOFF');
      await this.handleHandoff(t, 'complaint');
    }
  }

  // ───────────────────────────────────────── trade

  /** Reuse the open trade on this thread so valuation follow-ups don't spawn duplicates. */
  private async hydrateTradeFromConversation(t: Turn) {
    const st = t.st;
    if (st.trade?.requestId) return;
    const row = await this.prisma.tradeRequest.findFirst({
      where: {
        tenantId: t.tenantId,
        conversationId: t.s.conversationId,
        status: { notIn: ['CLOSED', 'CANCELLED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) return;
    st.trade = {
      ...st.trade,
      requestId: row.id,
      year: st.trade?.year ?? row.year ?? undefined,
      make: st.trade?.make ?? row.make ?? undefined,
      model: st.trade?.model ?? row.model ?? undefined,
      mileage: st.trade?.mileage ?? row.mileage ?? undefined,
    };
  }

  private async handleTrade(t: Turn) {
    if (await this.capBlocked(t, 'leadCapture')) return;
    const st = t.st;
    const e = t.u.entities.trade ?? {};
    st.trade = {
      ...st.trade,
      ...Object.fromEntries(
        Object.entries(e).filter(([, v]) => v !== undefined),
      ),
    };
    await this.hydrateTradeFromConversation(t);
    const tr0 = st.trade!;
    const toward = !!t.u.entities.tradeTowardPurchase;
    const valuationAsk = !!t.u.entities.tradeValuation;
    if (!tr0.year && !tr0.make && !tr0.model && !tr0.requestId && !toward) {
      this.ask(
        t,
        'trade_vehicle',
        tr(
          t.lang,
          'What are you trading in? Year, make, model, and approximate miles are the most useful.',
          '¿Qué vehículo entrega? Año, marca, modelo y millas aproximadas son lo más útil.',
        ),
        1,
      );
      return;
    }
    t.toolCount += 1;
    if (tr0.requestId) {
      await this.prisma.tradeRequest.updateMany({
        where: { id: tr0.requestId, tenantId: t.tenantId },
        data: {
          year: tr0.year ?? undefined,
          make: tr0.make ?? undefined,
          model: tr0.model ?? undefined,
          mileage: tr0.mileage ?? undefined,
          payoffAmount: tr0.payoff ?? undefined,
          ...(toward ? {} : { desiredVehicleVin: st.selectedVin ?? undefined }),
        },
      });
    } else {
      const row = await this.trade.createRequest({
        tenantId: t.tenantId,
        locationId: t.locationId,
        conversationId: t.s.conversationId,
        year: tr0.year,
        make: tr0.make,
        model: tr0.model,
        mileage: tr0.mileage,
        customerName: this.customerName(t),
        customerPhone: st.contact.phone,
        customerEmail: st.contact.email,
        notes: redactCreditSensitive(t.message).slice(0, 500),
      });
      tr0.requestId = row.id;
      // Licensed providers first (none configured → queued for a human appraiser).
      await this.appraisals.requestEstimate(t.tenantId, row.id);
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        'trade_submitted',
        {},
        t.s.externalKey,
      );
    }
    this.signal(t, 'trade_provided');
    t.sources.add('trade_request');
    const label =
      [tr0.year, tr0.make, tr0.model].filter(Boolean).join(' ') ||
      tr(t.lang, 'your vehicle', 'su vehículo');
    const miles = tr0.mileage
      ? tr(
          t.lang,
          ` with ${tr0.mileage.toLocaleString('en-US')} miles`,
          ` con ${tr0.mileage.toLocaleString('es-US')} millas`,
        )
      : '';
    if (!(valuationAsk && tr0.requestId)) {
      t.narration.push(
        toward
          ? tr(
              t.lang,
              `The ${label}${miles} stays your trade. I won't treat it as the vehicle you're buying, and I can't invent what it's worth.`,
              `El ${label}${miles} sigue siendo su vehículo a cuenta. No lo tomo como el que va a comprar, y no puedo inventar cuánto vale.`,
            )
          : tr(
              t.lang,
              `I've noted the ${label}${miles} as your trade-in.`,
              `Anoté su ${label}${miles} como vehículo a cuenta.`,
            ),
      );
    }
    const value = await this.appraisals.customerValue(
      t.tenantId,
      tr0.requestId!,
    );
    if (value) {
      const amt =
        value.amount != null
          ? money(value.amount)
          : `${money(value.low!)}–${money(value.high!)}`;
      const until = value.expiresAt
        ? dateLabel(value.expiresAt.toISOString().slice(0, 10), t.lang)
        : null;
      const valueMsg =
        value.kind === 'FINAL_OFFER'
          ? tr(
              t.lang,
              `The dealership's trade offer for it is ${amt}${until ? `, valid through ${until}` : ''}. It's separate from any financing decision.`,
              `La oferta de la agencia por su vehículo es de ${amt}${until ? `, válida hasta el ${until}` : ''}. Es independiente de cualquier decisión de financiamiento.`,
            )
          : value.kind === 'DEALER_APPRAISAL'
            ? tr(
                t.lang,
                `The team appraised it at ${amt}. A manager confirms the final offer.`,
                `El equipo lo valuó en ${amt}. Un gerente confirma la oferta final.`,
              )
            : tr(
                t.lang,
                `A market estimate puts it around ${amt} — that's an estimate, not an offer.`,
                `Una estimación de mercado lo ubica en ${amt} — es una estimación, no una oferta.`,
              );
      t.answers.push(valueMsg);
      t.facts.push(`Trade value (${value.kind}, dealership record): ${amt}`);
      t.evidence.push(
        this.evidenceSvc.verifiedConfig(
          t.tenantId,
          t.locationId,
          'trade_value',
          value.amount ?? value.low ?? 0,
          `trade_appraisal.${value.kind.toLowerCase()}`,
          new Date().toISOString(),
        ),
      );
    } else {
      t.answers.push(
        tr(
          t.lang,
          "I can't put a value on it here — the dealership appraises it, usually with a quick look in person.",
          'No puedo darle un valor aquí — la agencia lo valúa, normalmente con una revisión rápida en persona.',
        ),
      );
      t.evidence.push(
        this.evidenceSvc.unverified(
          t.tenantId,
          t.locationId,
          'trade_value',
          'Appraisal requires the dealership or an authorized appraisal provider.',
        ),
      );
      if (t.u.entities.tradeValuation) {
        this.ask(
          t,
          'trade_vehicle',
          !tr0.mileage
            ? tr(
                t.lang,
                "About how many miles are on it? That's the most useful detail still missing. I still won't invent a value.",
                '¿Cuántas millas tiene? Es el dato que más falta. Igual no voy a inventar un valor.',
              )
            : tr(
                t.lang,
                "How would you describe the condition — clean, average, or rough? I still can't put a dollar value on it from here.",
                '¿Cómo describiría la condición — limpio, promedio o áspero? Igual no puedo ponerle un valor desde aquí.',
              ),
          2,
        );
      }
    }
    t.cards.push({
      kind: 'trade',
      id: tr0.requestId!,
      summary: `${label}${miles}`,
      appraisalVerified: !!value,
      value: value
        ? {
            ...value,
            expiresAt: value.expiresAt ? value.expiresAt.toISOString() : null,
          }
        : null,
    });
    if (!tr0.mileage)
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'Roughly how many miles are on it?',
          '¿Aproximadamente cuántas millas tiene?',
        ),
        6,
      );
  }

  // ───────────────────────────────────────── inventory

  private async handleSelect(t: Turn) {
    const ref = await this.resolveVehicleReference(t);
    if (ref.ambiguous?.length) {
      t.vehicles = await this.withPaymentEstimates(t, ref.ambiguous);
      t.type = 'vehicle_carousel';
      await this.attachVehicleEvidence(t, ref.ambiguous);
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which of these did you mean?',
          '¿Cuál de estos quiso decir?',
        ),
        2,
      );
      return;
    }
    if (!ref.v) {
      if (t.u.entities.vin) {
        t.answers.push(
          tr(
            t.lang,
            "I couldn't find that VIN in the dealership's current inventory.",
            'No encontré ese VIN en el inventario actual de la agencia.',
          ),
        );
      }
      return;
    }
    const v = ref.v;
    t.st.selectedVin = v.vin;
    t.st.selectedLabel = vehicleLabel(v, true);
    t.st.selectedStock = v.stock ?? undefined;
    t.st.selectedStatus = v.status ?? undefined;
    this.rememberModels(t, [v]);
    this.signal(t, 'vehicle_selected');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'vehicle_view',
      { vin: v.vin },
      t.s.externalKey,
    );
    await this.attachVehicleEvidence(t, [v]);
    if (!isCustomerSellable(v)) {
      t.answers.push(
        tr(
          t.lang,
          `The ${vehicleLabel(v)} is no longer showing as available.`,
          `El ${vehicleLabel(v)} ya no aparece disponible.`,
        ),
      );
      const alts = await this.inventory.alternatives(t.tenantId, t.locationId, {
        make: v.make,
        model: v.model,
        bodyType: v.bodyType,
        price: v.price,
      });
      if (alts.length) {
        t.vehicles = await this.withPaymentEstimates(t, alts);
        t.type = 'vehicle_carousel';
        t.st.visibleVins = alts.map((a) => a.vin);
        await this.attachVehicleEvidence(t, alts);
        t.narration.push(
          tr(
            t.lang,
            'Here are the closest matches still in stock.',
            'Estas son las opciones más parecidas en existencia.',
          ),
        );
      }
      return;
    }
    // Only show the card when this turn isn't already producing a richer element.
    if (!t.vehicles) {
      t.vehicles = await this.withPaymentEstimates(t, [v]);
      t.type = 'vehicle_carousel';
    }
    t.facts.push(
      `Selected vehicle: ${vehicleLabel(v, true)} VIN ${v.vin}${v.price ? ` listed ${money(v.price)}` : ''}`,
    );
    if (
      !t.u.intents.some((i) =>
        [
          'PAYMENT_ESTIMATE',
          'SALES_APPOINTMENT',
          'TRADE_IN',
          'CREDIT_APPLICATION',
        ].includes(i.intent),
      )
    ) {
      const resumed = t.u.entities.resume;
      t.narration.push(
        resumed
          ? tr(
              t.lang,
              `Sure — back to the ${vehicleLabel(v, true)}.`,
              `Claro — volvamos al ${vehicleLabel(v)}.`,
            )
          : this.pick(
              t,
              t.lang === 'es'
                ? [`Buena elección — el ${vehicleLabel(v)}.`]
                : [
                    `Good pick — the ${vehicleLabel(v, true)}.`,
                    `The ${vehicleLabel(v, true)} — nice choice.`,
                    `Got it, the ${vehicleLabel(v, true)}.`,
                  ],
              'select',
            ),
      );
      if (resumed && t.st.payment.lastEstimate?.vin === v.vin) {
        const le = t.st.payment.lastEstimate;
        t.narration.push(
          tr(
            t.lang,
            `Last estimate we ran was about ${money(le.monthly)}/month with ${money(le.downPayment)} down over ${le.termMonths} months.`,
            `El último estimado fue de unos ${money(le.monthly)}/mes con ${money(le.downPayment)} de enganche a ${le.termMonths} meses.`,
          ),
        );
      }
      // A listed unit has no published price to estimate on: say what "listed" means and
      // offer the visit instead of a payment estimate.
      const unpriced = isListedUnit(v) && !v.price;
      if (unpriced) t.answers.push(await this.listedNote(t, v));
      const next = unpriced
        ? tr(
            t.lang,
            'Would you like to request a time to see it?',
            '¿Quiere pedir una hora para verlo?',
          )
        : this.salesNextStep(t);
      if (next) this.ask(t, 'none', next, 8);
    }
  }

  /** "It's listed in <store>'s current inventory as of <export time> — please confirm with the store." */
  private async listedNote(t: Turn, v: InventoryVehicle): Promise<string> {
    const store = await this.rooftop(t);
    return listedLine(t.lang === 'es' ? 'es' : 'en', {
      store: v.rooftopName || store.name,
      asOf: v.lastSeenAt,
      timezone: store.timezone,
      inTransit: v.lifecycle === 'IN_TRANSIT',
    });
  }

  private mergeCriteria(t: Turn) {
    const st = t.st;
    const v = t.u.entities.vehicle ?? {};
    const changedTarget =
      (v.model && v.model !== st.criteria.model) ||
      (v.make && v.make !== st.criteria.make && !v.model);
    if (changedTarget) {
      st.criteria = { maxPrice: st.criteria.maxPrice };
    }
    st.criteria = {
      ...st.criteria,
      ...Object.fromEntries(
        Object.entries(v).filter(([, val]) => val !== undefined),
      ),
      ...(t.u.entities.maxPrice ? { maxPrice: t.u.entities.maxPrice } : {}),
      ...(t.u.entities.features?.length
        ? { features: t.u.entities.features }
        : {}),
    };
  }

  private async handleSearch(t: Turn) {
    if (t.u.intents.some((i) => i.evidence === 'family needs')) {
      const max = t.st.criteria.maxPrice ?? t.u.entities.maxPrice;
      t.answers.push(
        tr(
          t.lang,
          `With the family in mind, here’s what fits${max ? ` under ${money(max)}` : ''}.`,
          `Pensando en la familia, esto es lo que encaja${max ? ` por menos de ${money(max)}` : ''}.`,
        ),
      );
    }
    if (await this.capBlocked(t, 'inventory')) return;
    this.mergeCriteria(t);
    const c = t.st.criteria;
    // ── group-routing hook 4/5: on the group site, ask which store before a search that more
    // than one rooftop can answer. Always null for a rooftop conversation.
    const storeAsk = await groupSearchGate(t.tenantId, c);
    if (storeAsk) {
      t.answers.push(storeAsk.text);
      t.quickReplies.push(...storeAsk.quickReplies);
      t.lockReply = true;
      return;
    }
    t.toolCount += 1;
    this.signal(t, 'inventory_search');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'inventory_search',
      { hasModel: !!c.model, hasBudget: !!c.maxPrice },
      t.s.externalKey,
    );
    let vehicles = await this.inventory.searchVehicles({
      tenantId: t.tenantId,
      locationId: t.locationId,
      ...c,
    });
    // Kept to tell whether the list below is still this exact search (its total is countable).
    const exactMatches = vehicles;
    let relaxedNote: string | null = null;
    if (vehicles.length === 0) {
      // Loosen ONE constraint for alternatives; never silently rewrite the saved criteria.
      const tries: Array<[string, Partial<typeof c>, string, string]> = [
        ['color', { color: undefined }, `in other colors`, 'en otros colores'],
        [
          'features',
          { features: undefined },
          'without every feature confirmed in the listing',
          'sin confirmar todas las características',
        ],
        [
          'maxPrice',
          { maxPrice: c.maxPrice ? Math.round(c.maxPrice * 1.1) : undefined },
          `up to ${c.maxPrice ? money(c.maxPrice * 1.1) : ''}`,
          `hasta ${c.maxPrice ? money(c.maxPrice * 1.1) : ''}`,
        ],
        [
          'year',
          { year: undefined },
          'from other model years',
          'de otros años',
        ],
      ];
      for (const [key, patch, en, es] of tries) {
        if ((c as Record<string, unknown>)[key] === undefined) continue;
        const alt = await this.inventory.searchVehicles({
          tenantId: t.tenantId,
          locationId: t.locationId,
          ...c,
          ...patch,
        });
        if (alt.length) {
          vehicles = alt;
          relaxedNote = tr(
            t.lang,
            `I didn't find an exact match, but here are a few ${en}.`,
            `No encontré una coincidencia exacta, pero aquí hay algunas opciones ${es}.`,
          );
          break;
        }
      }
    }
    let monthlyMiss = false;
    if (
      t.st.payment.maxMonthly &&
      vehicles.length &&
      (await this.cap(t, 'payments')).allowed
    ) {
      const withEst = await this.withPaymentEstimates(t, vehicles);
      const fits = withEst.filter(
        (v) =>
          v.estimatedPayment != null &&
          v.estimatedPayment <= t.st.payment.maxMonthly!,
      );
      if (fits.length) vehicles = fits;
      else monthlyMiss = true;
    }
    // "Pathfinder or Rogue?" — if the first has nothing verified, try the other(s) named.
    let altNote: string | null = null;
    if (vehicles.length === 0 && t.u.entities.alternativeModels?.length) {
      for (const alt of t.u.entities.alternativeModels) {
        const found = await this.inventory.searchVehicles({
          tenantId: t.tenantId,
          locationId: t.locationId,
          model: alt,
        });
        if (found.length) {
          altNote = tr(
            t.lang,
            `I don't see a ${c.model} I can verify in stock, but here ${found.length === 1 ? `is the ${found[0].model}` : `are ${found.length} ${found[0].model}s`} I can.`,
            `No veo un ${c.model} en existencia, pero aquí ${found.length === 1 ? `está el ${found[0].model}` : `hay ${found.length} ${found[0].model}`}.`,
          );
          vehicles = found;
          t.st.criteria = { ...t.st.criteria, model: alt };
          break;
        }
      }
    }
    if (vehicles.length === 0) {
      this.metrics.increment('inventory.miss');
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        'inventory_result',
        { count: 0 },
        t.s.externalKey,
      );
      const kind = await this.inventory.sourceKind(t.tenantId, t.locationId);
      const what =
        vehicleLabel(
          {
            make: c.model ? undefined : c.make,
            model: c.model,
            color: c.color,
          },
          true,
        ) || tr(t.lang, 'a match', 'una coincidencia');
      // Never imply that a miss in a demo/fixture dataset says anything about real stock.
      t.answers.push(
        kind === 'synthetic'
          ? tr(
              t.lang,
              `I don't see ${/^[aeiou]/i.test(what) ? 'an' : 'a'} ${what} in this demo's simulated inventory — that says nothing about the dealership's real stock.`,
              `No veo ${what} en el inventario simulado de esta demostración — eso no refleja el inventario real de la agencia.`,
            )
          : tr(
              t.lang,
              `I don't see ${/^[aeiou]/i.test(what) ? 'an' : 'a'} ${what} I can verify in this store's current inventory.`,
              `No veo ${what} que pueda verificar en el inventario actual de esta tienda.`,
            ),
      );
      // Offer genuinely similar vehicles that DO exist (same body style / make), never invented ones.
      const sim = await this.inventory.alternatives(t.tenantId, t.locationId, {
        make: c.model ? c.make : undefined,
        bodyType: c.bodyType ?? (c.model ? 'SUV' : undefined),
        price: c.maxPrice,
      });
      if (sim.length) {
        this.ask(
          t,
          'none',
          tr(
            t.lang,
            `Want me to show you similar ${c.bodyType ? `${c.bodyType}s` : 'vehicles'} that are in stock, or have the team check incoming vehicles?`,
            `¿Le muestro vehículos similares en existencia, o pido al equipo que revise los que vienen en camino?`,
          ),
          7,
        );
      } else {
        this.ask(
          t,
          'none',
          tr(
            t.lang,
            'Want me to have the team check incoming vehicles for you?',
            '¿Quiere que el equipo revise los vehículos que vienen en camino?',
          ),
          7,
        );
      }
      t.sources.add('inventory_db');
      return;
    }
    this.metrics.increment('inventory.hit');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'inventory_result',
      { count: vehicles.length },
      t.s.externalKey,
    );
    const shown = vehicles.slice(0, 6);
    const sameAsShown =
      !relaxedNote &&
      shown.length === t.st.visibleVins.length &&
      shown.every((v) => t.st.visibleVins.includes(v.vin));
    t.st.visibleVins = shown.map((v) => v.vin);
    this.rememberModels(t, shown);
    t.vehicles = await this.withPaymentEstimates(t, shown);
    t.type = 'vehicle_carousel';
    await this.attachVehicleEvidence(t, shown);
    const stale = t.evidence.some(
      (e) =>
        e.field === 'inventory_availability' && e.freshnessState !== 'fresh',
    );
    if (altNote) t.narration.push(altNote);
    else if (relaxedNote) t.narration.push(relaxedNote);
    else if (sameAsShown && shown.length > 1) {
      t.narration.push(
        tr(
          t.lang,
          `Those ${shown.length} are everything I can verify in stock for that right now.`,
          `Esos ${shown.length} son todos los que puedo verificar en existencia ahora.`,
        ),
      );
    } else if (monthlyMiss) {
      t.narration.push(
        tr(
          t.lang,
          `None of these come in under ${money(t.st.payment.maxMonthly!)}/month with ${t.st.payment.downPayment ? `${money(t.st.payment.downPayment)} down` : 'nothing down'} at an example rate — here are the closest.`,
          `Ninguno queda por debajo de ${money(t.st.payment.maxMonthly!)}/mes con ${t.st.payment.downPayment ? `${money(t.st.payment.downPayment)} de enganche` : 'cero enganche'} a una tasa de ejemplo — estos son los más cercanos.`,
        ),
      );
    } else {
      // Name the model the way the inventory does ("QX60", "CR-V"), not the parser's casing.
      const shownModel =
        c.model &&
        shown.every((v) =>
          (v.model ?? '').toLowerCase().startsWith(c.model!.toLowerCase()),
        )
          ? (shown.find(
              (v) => (v.model ?? '').toLowerCase() === c.model!.toLowerCase(),
            )?.model ?? c.model)
          : c.model;
      const what =
        vehicleLabel(
          {
            model: shownModel,
            make: c.model ? undefined : c.make,
            color: c.color,
          },
          true,
        ) || tr(t.lang, 'vehicle', 'vehículo');
      const plural = /s$/.test(what) ? what : `${what}s`;
      const under = c.maxPrice
        ? tr(
            t.lang,
            ` under ${money(c.maxPrice)}`,
            ` por menos de ${money(c.maxPrice)}`,
          )
        : '';
      // "What's your cheapest Jeep?" — answer the superlative directly from the results.
      if (
        shown.length > 1 &&
        /\b(cheapest|least expensive|lowest[- ]priced|most affordable|most expensive|priciest)\b/i.test(
          t.message,
        )
      ) {
        const priced = shown.filter((x) => x.price);
        const pick = /most expensive|priciest/i.test(t.message)
          ? [...priced].sort((a, b) => b.price! - a.price!)[0]
          : [...priced].sort((a, b) => a.price! - b.price!)[0];
        if (pick)
          t.answers.push(
            tr(
              t.lang,
              `The ${/most expensive|priciest/i.test(t.message) ? 'highest' : 'lowest'}-priced one here is the ${vehicleLabel(pick, true)} at ${money(pick.price!)}${pick.simulated ? ' (demo figure)' : ''}.`,
              `El de ${/most expensive|priciest/i.test(t.message) ? 'mayor' : 'menor'} precio aquí es el ${vehicleLabel(pick, true)} en ${money(pick.price!)}${pick.simulated ? ' (cifra de demostración)' : ''}.`,
            ),
          );
      }
      // The cards show at most six and a search returns at most 24: say the true total and,
      // when nothing narrowed it to new or used, how it splits.
      const exact = vehicles === exactMatches;
      const total =
        exact && vehicles.length >= 24
          ? ((await this.inventory.countVehicles({
              tenantId: t.tenantId,
              locationId: t.locationId,
              ...c,
            })) ?? vehicles.length)
          : vehicles.length;
      const split =
        exact && !c.condition
          ? await this.inventory
              .conditionCounts({
                tenantId: t.tenantId,
                locationId: t.locationId,
                ...c,
              })
              .catch(() => null)
          : null;
      const lang = t.lang === 'es' ? 'es' : 'en';
      const splitNote =
        split &&
        split.new + split.used + split.other === total &&
        [split.new, split.used, split.other].filter(Boolean).length > 1
          ? ` — ${conditionSplit(lang, split)}`
          : '';
      const more =
        total > shown.length
          ? tr(
              t.lang,
              `${splitNote ? ';' : ' —'} here are ${shown.length} of them`,
              `${splitNote ? ';' : ' —'} aquí van ${shown.length}`,
            )
          : '';
      const esWhat =
        c.model || c.make || c.color ? esColorLabel(what) : 'opciones';
      // "In stock" is only said about vehicles that are; in-transit units are named as such.
      const transit = shown.filter((x) => x.status === 'IN_TRANSIT').length;
      if (shown.length === 1 && transit === 1) {
        t.narration.push(
          tr(
            t.lang,
            `I found one ${what}${under} — it’s marked in transit, so it isn’t here yet.`,
            `Encontré un ${esColorLabel(what)}${under} — aparece en tránsito, así que aún no está en el lote.`,
          ),
        );
      } else if (transit > 0) {
        t.narration.push(
          tr(
            t.lang,
            transit === shown.length
              ? `I found ${shown.length} ${plural}${under} — all marked in transit, so none are here yet. Tell me which one catches your eye.`
              : `I found ${shown.length} ${plural}${under} — ${transit} marked in transit, the rest in stock. Tell me which one catches your eye.`,
            `Encontré ${shown.length} opciones${under} — ${transit === shown.length ? 'todas' : transit} en tránsito. Dígame cuál le llama la atención.`,
          ),
        );
      } else
        t.narration.push(
          shown.length === 1
            ? this.pick(
                t,
                t.lang === 'es'
                  ? [
                      `Encontré un ${esColorLabel(what)} que puedo verificar en existencia${under}.`,
                    ]
                  : [
                      `Here's the one ${what} I can verify in stock right now${under}.`,
                      `I found one ${what}${under} — take a look.`,
                    ],
                'found1',
              )
            : this.pick(
                t,
                t.lang === 'es'
                  ? [
                      `Encontré ${total} ${esWhat}${under}${splitNote}${more}. Dígame cuál le llama la atención.`,
                    ]
                  : more || splitNote
                    ? [
                        `I found ${total} ${plural}${under}${splitNote}${more}. Tell me which one catches your eye.`,
                      ]
                    : [
                        `I found ${total} ${plural}${under} worth a look. Tell me which one catches your eye.`,
                        `Here are ${total} ${plural}${under} in stock right now — take a look.`,
                      ],
                'foundN',
              ),
        );
    }
    this.noteSimulated(t, shown);
    if (stale) {
      t.answers.push(
        tr(
          t.lang,
          "Heads up: some of this inventory data hasn't refreshed recently, so the team will confirm availability.",
          'Aviso: parte del inventario no se ha actualizado recientemente, el equipo confirmará disponibilidad.',
        ),
      );
    }
    t.facts.push(
      `Vehicles shown: ${shown.map((v) => `${vehicleLabel(v, true)}${v.price ? ` ${money(v.price)}` : ''}`).join('; ')}`,
    );
    if (shown.length === 1) {
      t.st.selectedVin = shown[0].vin;
      t.st.selectedLabel = vehicleLabel(shown[0], true);
      t.st.selectedStock = shown[0].stock ?? undefined;
      t.st.selectedStatus = shown[0].status ?? undefined;
      const next = this.salesNextStep(t);
      if (next) this.ask(t, 'none', next, 9);
    } else if (shown.length > 3 && !c.maxPrice && !t.st.payment.maxMonthly) {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'Is there a budget or a must-have feature I should narrow these down by?',
          '¿Hay un presupuesto o una característica indispensable para filtrarlos?',
        ),
        9,
      );
    }
  }

  private async handleFeatureFilter(t: Turn) {
    const feats = t.u.entities.features ?? [];
    let pool = await this.loadVisible(t);
    if (!pool.length && t.st.selectedVin) {
      const v = await this.inventory.getVehicleByVin(
        t.tenantId,
        t.st.selectedVin,
      );
      pool = v ? [v] : [];
    }
    if (!pool.length) return this.handleSearch(t);
    t.toolCount += 1;
    this.signal(t, 'feature_question');
    const yes: InventoryVehicle[] = [];
    const unknown: InventoryVehicle[] = [];
    for (const v of pool) {
      const results = feats.map((f) =>
        vehicleHasFeature(
          (v as InventoryVehicle & { features?: string[] }).features,
          f,
        ),
      );
      if (results.every((r) => r === true)) yes.push(v);
      else if (results.some((r) => r === null)) unknown.push(v);
    }
    const featLabel = feats.join(tr(t.lang, ' and ', ' y '));
    t.evidence.push(
      this.evidenceSvc.verifiedConfig(
        t.tenantId,
        t.locationId,
        'vehicle_feature',
        yes.length,
        'inventory_feed.features',
        new Date().toISOString(),
      ),
    );
    if (yes.length) {
      t.narration.push(
        yes.length === 1
          ? tr(
              t.lang,
              `The ${vehicleLabel(yes[0], true)} lists ${featLabel}.`,
              `El ${vehicleLabel(yes[0])} incluye ${featLabel}.`,
            )
          : tr(
              t.lang,
              `${yes.length} of them list ${featLabel}.`,
              `${yes.length} de ellos incluyen ${featLabel}.`,
            ),
      );
      t.vehicles = await this.withPaymentEstimates(t, yes);
      t.type = 'vehicle_carousel';
      t.st.visibleVins = yes.map((v) => v.vin);
      if (yes.length === 1) {
        t.st.selectedVin = yes[0].vin;
        t.st.selectedLabel = vehicleLabel(yes[0], true);
        t.st.selectedStock = yes[0].stock ?? undefined;
        t.st.selectedStatus = yes[0].status ?? undefined;
      }
      await this.attachVehicleEvidence(t, yes);
    } else {
      t.narration.push(
        tr(
          t.lang,
          `None of those list ${featLabel} in the dealership's data.`,
          `Ninguno de esos indica ${featLabel} en los datos de la agencia.`,
        ),
      );
    }
    if (unknown.length) {
      t.narration.push(
        tr(
          t.lang,
          `The listing data doesn't say either way for ${unknown.length === 1 ? `the ${vehicleLabel(unknown[0], true)}` : `${unknown.length} others`}, so the team would need to confirm.`,
          `Los datos no lo indican para ${unknown.length === 1 ? `el ${vehicleLabel(unknown[0])}` : `${unknown.length} más`}, el equipo tendría que confirmarlo.`,
        ),
      );
    }
    this.ask(
      t,
      'none',
      tr(
        t.lang,
        'Want me to estimate a payment on one?',
        '¿Le calculo un pago estimado en alguno?',
      ),
      8,
    );
  }

  // ───────────────────────────────────────── payments / finance

  private async handlePayment(t: Turn) {
    if (await this.capBlocked(t, 'payments')) return;
    // Comparing a few vehicles and no single one picked → estimate each, same assumptions.
    if (
      !t.st.selectedVin &&
      t.st.compareVins.length >= 2 &&
      !t.u.entities.vehicle?.model &&
      !t.u.entities.vin
    ) {
      return this.handleMultiPayment(t, t.st.compareVins.slice(0, 3));
    }
    let v: InventoryVehicle | undefined;
    if (t.st.selectedVin)
      v =
        (await this.inventory.getVehicleByVin(t.tenantId, t.st.selectedVin)) ??
        undefined;
    if (!v) {
      const ref = await this.resolveVehicleReference(t);
      if (
        !ref.v &&
        !t.u.entities.vehicle?.model &&
        t.st.visibleVins.length >= 2 &&
        t.st.visibleVins.length <= 3
      ) {
        // A few on screen: estimate each with the same assumptions instead of quizzing.
        return this.handleMultiPayment(t, t.st.visibleVins);
      }
      if (ref.ambiguous?.length || (!ref.v && t.st.visibleVins.length > 1)) {
        this.ask(
          t,
          'vehicle_choice',
          tr(
            t.lang,
            'Which one should I run the numbers on?',
            '¿Con cuál calculo los números?',
          ),
          2,
        );
        return;
      }
      v = ref.v;
    }
    if (!v) {
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which vehicle should I estimate? I can search inventory if you tell me what you have in mind.',
          '¿Qué vehículo calculo? Puedo buscar en el inventario si me dice qué busca.',
        ),
        3,
      );
      return;
    }
    if (!v.price && isListedUnit(v)) {
      // Listed units carry no published price; the conversation lane can still run the
      // arithmetic on numbers the customer brings.
      t.answers.push(
        tr(
          t.lang,
          `The store hasn’t published a price for the ${vehicleLabel(v)}, so I can’t estimate a payment on it. If you have a price, rate and term in mind, I can run those numbers.`,
          `La agencia no ha publicado un precio para el ${vehicleLabel(v)}, así que no puedo estimar un pago. Si tiene un precio, tasa y plazo en mente, puedo calcular con esos números.`,
        ),
      );
      return;
    }
    if (!v.price || !isCustomerSellable(v)) {
      t.answers.push(
        tr(
          t.lang,
          `I don't have a current listed price for the ${vehicleLabel(v)}, so I can't estimate a payment on it.`,
          `No tengo un precio vigente para el ${vehicleLabel(v)}, así que no puedo estimar un pago.`,
        ),
      );
      return;
    }
    t.st.selectedVin = v.vin;
    t.st.selectedLabel = vehicleLabel(v, true);
    t.st.selectedStock = v.stock ?? undefined;
    t.st.selectedStatus = v.status ?? undefined;
    if (
      (t.u.entities.leaseOrPurchase ?? t.st.payment.leaseOrPurchase) === 'lease'
    ) {
      t.answers.push(
        tr(
          t.lang,
          `I don't have verified lease terms — money factor, residual, or mileage — for the ${vehicleLabel(v)}, so I won't show a finance payment as if it were a lease. I can estimate a finance payment if you want that, or save the lease question for the finance team.`,
          `No tengo términos de arrendamiento verificados para el ${vehicleLabel(v)}, así que no voy a mostrar un pago de financiamiento como si fuera un arrendamiento. Puedo estimar un pago de financiamiento si lo desea, o dejar la pregunta de arrendamiento para el equipo.`,
        ),
      );
      return;
    }
    t.toolCount += 1;
    const policy = await this.getPolicy(t);
    const est: PolicyEstimate = this.payments.estimateWithPolicy({
      price: v.price,
      policy,
      downPayment: t.st.payment.downPayment,
      termMonths: t.st.payment.termMonths,
      customerApr: t.st.payment.customerApr,
    });
    await this.attachVehicleEvidence(t, [v]);
    t.sources.add('payment_calculator');
    t.evidence.push(
      t.st.payment.customerApr !== undefined
        ? this.evidenceSvc.verifiedConfig(
            t.tenantId,
            t.locationId,
            'finance_apr',
            est.breakdown.apr,
            'customer_provided',
            new Date().toISOString(),
          )
        : this.evidenceSvc.unverified(
            t.tenantId,
            t.locationId,
            'finance_apr',
            'Illustrative rate — not a lender or dealer offer.',
          ),
    );
    const prevEstimate = t.st.payment.lastEstimate;
    t.st.payment.lastEstimate = {
      vin: v.vin,
      monthly: est.monthlyPayment,
      apr: est.breakdown.apr,
      aprSource: est.aprSource,
      termMonths: est.breakdown.termMonths,
      downPayment: est.breakdown.downPayment,
      tradeEquity: 0,
      includesTaxAndFees: est.includesTaxAndFees,
      policyVersion: est.policyVersion,
    };
    this.signal(t, 'payment_estimate');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'payment_estimate',
      { aprSource: est.aprSource, policyMode: est.policyMode },
      t.s.externalKey,
    );
    const down = est.breakdown.downPayment;
    const prev = prevEstimate;
    const adjusting = !!prev && prev.vin === v.vin;
    const downText =
      down > 0
        ? tr(t.lang, `${money(down)} down`, `${money(down)} de enganche`)
        : tr(t.lang, 'nothing down', 'cero enganche');
    const lead = adjusting
      ? this.pick(
          t,
          t.lang === 'es'
            ? [
                `Con ${downText} a ${est.breakdown.termMonths} meses, baja a unos ${money(est.monthlyPayment)} al mes.`,
              ]
            : [
                `With ${downText} over ${est.breakdown.termMonths} months, that comes to about ${money(est.monthlyPayment)} a month.`,
                `At ${downText} and ${est.breakdown.termMonths} months, you'd be around ${money(est.monthlyPayment)} a month.`,
              ],
          'pay-adj',
        )
      : tr(
          t.lang,
          `For the ${vehicleLabel(v)} at ${money(v.price)}, you're looking at roughly ${money(est.monthlyPayment)} a month with ${downText} over ${est.breakdown.termMonths} months.`,
          `Para el ${vehicleLabel(v)} de ${money(v.price)}, serían unos ${money(est.monthlyPayment)} al mes con ${downText} a ${est.breakdown.termMonths} meses.`,
        );
    if (adjusting && prev && prev.monthly !== est.monthlyPayment) {
      const diff = Math.round(prev.monthly - est.monthlyPayment);
      t.narration.push(
        `${lead} ${
          diff > 0
            ? tr(
                t.lang,
                `That's about ${money(diff)} less than before.`,
                `Unos ${money(diff)} menos que antes.`,
              )
            : tr(
                t.lang,
                `That's about ${money(-diff)} more than before.`,
                `Unos ${money(-diff)} más que antes.`,
              )
        }`,
      );
    } else t.narration.push(lead);
    // ONE concise disclosure in the reply; the card carries the detailed terms.
    t.narration.push(
      est.aprSource === 'CUSTOMER'
        ? tr(
            t.lang,
            `That's at the ${est.breakdown.apr}% rate you mentioned${est.includesTaxAndFees ? '' : ', before taxes and fees'} — an estimate, not a financing offer.`,
            `Con la tasa de ${est.breakdown.apr}% que mencionó${est.includesTaxAndFees ? '' : ', sin impuestos ni cargos'} — es un estimado, no una oferta de financiamiento.`,
          )
        : tr(
            t.lang,
            `That uses an example ${est.breakdown.apr}% rate${est.includesTaxAndFees ? '' : ' and leaves out taxes and fees'} — an estimate, not a financing offer.`,
            `Usa una tasa de ejemplo de ${est.breakdown.apr}%${est.includesTaxAndFees ? '' : ' y no incluye impuestos ni cargos'} — es un estimado, no una oferta de financiamiento.`,
          ),
    );
    if (/\b(with (?:my|the|a) trade|trade(?:-| )in value)\b/i.test(t.message))
      t.narration.push(
        tr(
          t.lang,
          "I haven't included a trade value — that needs an appraisal from the team before it can count toward the numbers.",
          'No incluí el valor de su vehículo a cuenta — necesita una valuación del equipo primero.',
        ),
      );
    if (t.st.payment.maxMonthly) {
      const target = t.st.payment.maxMonthly;
      if (est.monthlyPayment > target) {
        // Deterministic: the down payment that would reach the target at the same term/rate.
        const need = this.payments.estimateWithPolicy({
          price: v.price,
          policy,
          downPayment: 0,
          termMonths: est.breakdown.termMonths,
          customerApr: t.st.payment.customerApr,
        });
        const perDollar = need.monthlyPayment / Math.max(1, v.price);
        const downNeeded =
          Math.ceil((v.price - target / Math.max(perDollar, 1e-9)) / 500) * 500;
        t.narration.push(
          downNeeded > down && downNeeded < v.price
            ? tr(
                t.lang,
                `To land under ${money(target)} a month at that term, you'd need roughly ${money(downNeeded)} down — or a longer term.`,
                `Para quedar por debajo de ${money(target)} al mes a ese plazo, necesitaría unos ${money(downNeeded)} de enganche — o un plazo más largo.`,
              )
            : tr(
                t.lang,
                `That's above your ${money(target)} a month target.`,
                `Eso está por encima de su meta de ${money(target)} al mes.`,
              ),
        );
      } else {
        t.narration.push(
          tr(
            t.lang,
            `That keeps you under your ${money(target)} target.`,
            `Así queda por debajo de su meta de ${money(target)}.`,
          ),
        );
      }
    }
    t.cards.push({
      kind: 'payment',
      vin: v.vin,
      vehicleLabel: vehicleLabel(v, true),
      product: 'finance',
      status: 'estimate',
      monthly: est.monthlyPayment,
      apr: est.breakdown.apr,
      aprSource: est.aprSource,
      termMonths: est.breakdown.termMonths,
      downPayment: down,
      tradeEquity: 0,
      price: v.price,
      includesTaxAndFees: est.includesTaxAndFees,
      disclaimer: est.disclaimer,
      policyVersion: est.policyVersion,
    });
    t.legacyPayment = {
      monthlyPayment: est.monthlyPayment,
      termMonths: est.breakdown.termMonths,
      apr: est.breakdown.apr,
      downPayment: down,
      vehicleVin: v.vin,
      price: v.price,
    };
    if (!t.vehicles) t.type = 'payment_summary';
    t.facts.push(
      `Payment estimate (computed, not an offer): ${money(est.monthlyPayment)}/mo, ${est.breakdown.termMonths} mo, ${est.breakdown.apr}% ${est.aprSource}, ${money(down)} down, price ${money(v.price)}`,
    );
    if ((await this.cap(t, 'leadCapture')).allowed) {
      const fr = await this.finance.upsertForConversation({
        tenantId: t.tenantId,
        locationId: t.locationId,
        conversationId: t.s.conversationId,
        vehicleVin: v.vin,
        desiredPayment: t.st.payment.maxMonthly ?? null,
        downPayment: t.st.payment.downPayment ?? null,
        termMonths: t.st.payment.termMonths ?? null,
        leaseOrPurchase:
          t.st.payment.leaseOrPurchase === 'cash'
            ? null
            : (t.st.payment.leaseOrPurchase ?? null),
        customerApr: t.st.payment.customerApr ?? null,
        tradeInterest: !!t.st.trade?.requestId,
      });
      t.st.finance = { ...t.st.finance, requestId: fr.id };
    }
    this.ask(
      t,
      'none',
      adjusting
        ? tr(
            t.lang,
            'Want to try another down payment or term, or see the out-the-door price?',
            '¿Probamos otro enganche o plazo, o le muestro el precio final?',
          )
        : tr(
            t.lang,
            'Want to adjust the down payment or term?',
            '¿Quiere ajustar el enganche o el plazo?',
          ),
      9,
    );
    this.lockFinanceEducationReply(t);
  }

  /** Same assumptions across the vehicles being compared — consistent, deterministic. */
  private async handleMultiPayment(t: Turn, vins: string[]) {
    const vs = (await this.inventory.getVehiclesByVin(t.tenantId, vins)).filter(
      (v) => v.price && isCustomerSellable(v),
    );
    if (!vs.length) return;
    t.toolCount += 1;
    const withEst = await this.withPaymentEstimates(t, vs);
    t.vehicles = withEst;
    t.type = vs.length > 1 ? 'vehicle_compare' : 'vehicle_carousel';
    await this.attachVehicleEvidence(t, vs);
    t.sources.add('payment_calculator');
    const pa = (
      withEst[0] as InventoryVehicle & {
        paymentAssumptions?: {
          apr: number;
          termMonths: number;
          downPayment: number;
          includesTaxAndFees: boolean;
        };
      }
    ).paymentAssumptions;
    const parts = withEst.map(
      (v) =>
        `${money(v.estimatedPayment ?? 0)}${tr(t.lang, '/mo for the ', '/mes el ')}${[v.year, v.model, v.trim].filter(Boolean).join(' ')}`,
    );
    const down = pa?.downPayment ?? 0;
    t.narration.push(
      tr(
        t.lang,
        `With ${down ? `${money(down)} down` : 'nothing down'} over ${pa?.termMonths ?? 72} months: ${parts.join('; ')}.`,
        `Con ${down ? `${money(down)} de enganche` : 'cero enganche'} a ${pa?.termMonths ?? 72} meses: ${parts.join('; ')}.`,
      ),
    );
    t.narration.push(
      tr(
        t.lang,
        `Those use an example ${pa?.apr ?? ''}% rate${pa?.includesTaxAndFees ? '' : ' and leave out taxes and fees'} — estimates, not financing offers.`,
        `Usan una tasa de ejemplo de ${pa?.apr ?? ''}%${pa?.includesTaxAndFees ? '' : ' sin impuestos ni cargos'} — son estimados, no ofertas.`,
      ),
    );
    this.signal(t, 'payment_estimate');
    t.facts.push(
      `Payment estimates (computed, not offers): ${withEst.map((v) => `${v.vin} ${money(v.estimatedPayment ?? 0)}/mo`).join('; ')}`,
    );
    this.ask(
      t,
      'none',
      tr(
        t.lang,
        'Want to focus on one of these?',
        '¿Quiere enfocarse en uno de estos?',
      ),
      9,
    );
    this.lockFinanceEducationReply(t);
  }

  /** Keep finance/credit/APR copy on the deterministic server draft (no approval claims). */
  private lockFinanceEducationReply(t: Turn) {
    t.lockReply = true;
    for (const line of [...t.answers, ...t.narration]) {
      if (flagsBannedFinanceApprovalPhrases(line).length)
        this.logger.warn(
          `Finance education copy flagged banned phrase: ${line.slice(0, 160)}`,
        );
    }
  }

  private async handleFinance(t: Turn) {
    if (await this.capBlocked(t, 'leadCapture')) return;
    t.toolCount += 1;
    const fr = await this.finance.upsertForConversation({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      vehicleVin: t.st.selectedVin ?? null,
      desiredPayment: t.st.payment.maxMonthly ?? null,
      downPayment: t.st.payment.downPayment ?? null,
      termMonths: t.st.payment.termMonths ?? null,
      leaseOrPurchase:
        t.st.payment.leaseOrPurchase === 'cash'
          ? null
          : (t.st.payment.leaseOrPurchase ?? null),
      customerApr: t.st.payment.customerApr ?? null,
      tradeInterest: !!t.st.trade?.requestId,
      customer: {
        name: this.customerName(t),
        phone: t.st.contact.phone,
        email: t.st.contact.email,
      },
    });
    t.st.finance = { ...t.st.finance, requestId: fr.id };
    this.signal(t, 'finance_interest');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'finance_started',
      {},
      t.s.externalKey,
    );
    t.evidence.push(
      this.evidenceSvc.unverified(
        t.tenantId,
        t.locationId,
        'finance_approval',
        'Approval only from the dealership finance team or lender.',
      ),
    );
    if (t.u.entities.approvalQuestion && t.st.finance?.creditLinkOffered) {
      t.answers.push(
        tr(
          t.lang,
          "No — filling out the application isn't an approval. The dealership's finance team and its lenders review it and follow up with any actual offer and terms.",
          'No — llenar la solicitud no es una aprobación. El equipo de finanzas y sus prestamistas la revisan y le comunican cualquier oferta real y sus términos.',
        ),
      );
    } else if (t.u.entities.creditConcern) {
      t.answers.push(
        tr(
          t.lang,
          'That’s more common than you’d think, and it doesn’t automatically rule anything out — lenders look at the whole picture, including income and down payment. I can’t promise an approval or a rate, but the finance team works with a range of credit situations.',
          'Es más común de lo que parece y no descarta nada automáticamente — los prestamistas ven el panorama completo, incluido ingreso y enganche. No puedo prometer aprobación ni tasa, pero el equipo de finanzas trabaja con distintas situaciones de crédito.',
        ),
      );
    } else if (
      /\b(approved|approve|rate|my rate|credit score|bad credit)\b/i.test(
        t.message,
      )
    ) {
      t.narration.push(
        tr(
          t.lang,
          "I can't tell you what rate you'd get or whether you'd be approved — that comes from the dealership's lenders after a credit application. Only a lender can say what you'd qualify for; the finance team can walk through options after an application.",
          'No puedo decirle qué tasa obtendría ni si sería aprobado — eso lo determinan los prestamistas de la agencia después de una solicitud de crédito. Solo un prestamista puede decirle para qué califica; el equipo de finanzas puede explicarle las opciones después de una solicitud.',
        ),
      );
    }
    if (
      /payment method/.test(
        t.u.intents.find((i) => i.intent === 'FINANCE_REQUEST')?.evidence ?? '',
      )
    )
      t.answers.push(
        tr(
          t.lang,
          t.st.payment.leaseOrPurchase === 'lease'
            ? 'Leasing — got it.'
            : 'Financing — got it. You can still get the out-the-door price without applying for credit.',
          t.st.payment.leaseOrPurchase === 'lease'
            ? 'Arrendamiento — entendido.'
            : 'Financiamiento — entendido. Puede obtener el precio final sin solicitar crédito.',
        ),
      );
    if (!t.handled.has('CREDIT_APPLICATION')) {
      const res = await this.credit.resolve(t.tenantId, t.locationId);
      if (res.available && !t.st.finance?.creditLinkOffered) {
        if (
          /\bcan i finance\b|\bfinance (?:it|this|that|one|the)\b/i.test(
            t.message,
          )
        )
          t.answers.push(
            tr(
              t.lang,
              t.st.selectedLabel
                ? `Yes — you can finance the ${t.st.selectedLabel} through the dealership.`
                : 'Yes — the dealership offers financing.',
              'Sí — puede financiarlo con la agencia.',
            ),
          );
        this.ask(
          t,
          'confirm_credit_link',
          tr(
            t.lang,
            "Want me to pull up the dealership's secure credit application? It opens in a new tab, so your financial details stay out of this chat.",
            '¿Le muestro la solicitud de crédito segura de la agencia? Se abre en otra pestaña, así sus datos financieros no pasan por este chat.',
          ),
          4,
        );
      } else if (!res.available) {
        this.ask(
          t,
          'confirm_handoff',
          tr(
            t.lang,
            'Want me to have the finance team reach out?',
            '¿Quiere que el equipo de finanzas le contacte?',
          ),
          5,
        );
      }
    }
    this.lockFinanceEducationReply(t);
  }

  private async handleCreditApp(t: Turn) {
    if (await this.capBlocked(t, 'leadCapture')) return;
    t.toolCount += 1;
    const fr = await this.finance.upsertForConversation({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      vehicleVin: t.st.selectedVin ?? null,
      downPayment: t.st.payment.downPayment ?? null,
      desiredPayment: t.st.payment.maxMonthly ?? null,
      tradeInterest: !!t.st.trade?.requestId,
      customer: {
        name: this.customerName(t),
        phone: t.st.contact.phone,
        email: t.st.contact.email,
      },
    });
    t.st.finance = { ...t.st.finance, requestId: fr.id };
    const res = await this.credit.resolve(t.tenantId, t.locationId);
    if (!res.available) {
      t.answers.push(
        tr(
          t.lang,
          "I don't have the dealership's online credit application set up in this chat yet, and I don't want to send you anywhere unofficial.",
          'Aún no tengo la solicitud de crédito en línea de la agencia en este chat, y no quiero enviarle a un sitio no oficial.',
        ),
      );
      this.ask(
        t,
        'confirm_handoff',
        tr(
          t.lang,
          'Want me to have the finance team reach out to get you started?',
          '¿Quiere que el equipo de finanzas le contacte para empezar?',
        ),
        3,
      );
      this.lockFinanceEducationReply(t);
      return;
    }
    const again = !!t.st.finance?.creditLinkOffered;
    await this.credit.markOffered(t.tenantId, fr.id, t.locationId);
    t.st.finance.creditLinkOffered = true;
    t.st.finance.creditPreview = !!res.preview;
    this.signal(t, 'credit_link_offered');
    const url = this.credit.trackedPath(fr.id, t.tenantId);
    const provider = res.config.providerName;
    t.cards.push({
      kind: 'credit_application',
      label: tr(
        t.lang,
        'Secure Credit Application',
        'Solicitud de crédito segura',
      ),
      url,
      providerName: provider,
      cta: tr(t.lang, 'Apply for Financing', 'Solicitar financiamiento'),
      note: tr(
        t.lang,
        'Opens securely in a new tab.',
        'Se abre de forma segura en otra pestaña.',
      ),
      preview: res.preview,
    });
    t.sources.add('credit_application_config');
    const via = provider
      ? tr(
          t.lang,
          ` It opens through ${provider}`,
          ` Se abre a través de ${provider}`,
        )
      : tr(t.lang, ' It opens in a new tab', ' Se abre en otra pestaña');
    t.narration.push(
      again
        ? tr(
            t.lang,
            `Yes — it's completely online. Tap Apply for Financing and it opens in a new tab.`,
            'Sí — es completamente en línea. Toque Solicitar financiamiento y se abre en otra pestaña.',
          )
        : tr(
            t.lang,
            `Of course. Here's the dealership's secure credit application.${via}, so your sensitive financial information stays out of this chat.`,
            `Claro. Aquí está la solicitud de crédito segura de la agencia.${via}, así su información financiera no pasa por este chat.`,
          ),
    );
    if (res.preview)
      t.narration.push(
        tr(
          t.lang,
          `(Demo preview: the live ${provider ?? 'provider'} link stays off until ${provider ?? 'the provider'} and the dealership confirm it for this store.)`,
          `(Vista previa: el enlace real de ${provider ?? 'el proveedor'} sigue apagado hasta que ${provider ?? 'el proveedor'} y la agencia lo confirmen.)`,
        ),
      );
    if (!again) {
      t.narration.push(
        tr(
          t.lang,
          'Once you’ve completed it, the finance team can review the next steps — applying isn’t an approval.',
          'Cuando la complete, el equipo de finanzas revisará los siguientes pasos — aplicar no es una aprobación.',
        ),
      );
      // Only offer a drive on a car that's actually on the lot.
      if (
        t.st.selectedVin &&
        !t.st.appointment &&
        t.st.selectedStatus === 'AVAILABLE'
      )
        this.ask(
          t,
          'none',
          tr(
            t.lang,
            'I can also help you set up a test drive in the meantime, if you’d like.',
            'Mientras tanto también le puedo ayudar a agendar una prueba de manejo.',
          ),
          9,
        );
    }
    this.lockFinanceEducationReply(t);
  }

  // ───────────────────────────────────────── out-the-door

  private async handleOtd(t: Turn) {
    const st = t.st;
    const e = t.u.entities;
    if (
      e.policyTopic === 'cash_vs_finance' &&
      !t.handled.has('KNOWLEDGE_QUESTION')
    ) {
      await this.handlePolicyTopic(t);
      t.handled.add('KNOWLEDGE_QUESTION');
    }
    if (e.taxQuestion) await this.handleTaxQuestion(t);
    if (e.leaseOrPurchase === 'cash')
      st.otd = { ...st.otd, paymentMethod: 'CASH' };
    else if (e.leaseOrPurchase === 'lease')
      st.otd = { ...st.otd, paymentMethod: 'LEASE' };
    if (e.zip) st.otd = { ...st.otd, zip: e.zip };
    if (e.registrationPlace) {
      st.otd = { ...st.otd, registrationPlace: e.registrationPlace };
      t.answers.push(
        tr(
          t.lang,
          `I've noted ${e.registrationPlace} for registration.`,
          `Anoté ${e.registrationPlace} para el registro.`,
        ),
      );
    }
    let v: InventoryVehicle | null = null;
    if (st.selectedVin)
      v = await this.inventory.getVehicleByVin(t.tenantId, st.selectedVin);
    if (!v) {
      const ref = await this.resolveVehicleReference(t);
      v = ref.v ?? null;
    }
    if (!v && st.pageVehicle && (await this.cap(t, 'leadCapture')).allowed) {
      // On a vehicle page with no verified inventory record: a specialist prepares the number.
      this.wantSpecialist(t, 'otd');
      t.answers.push(
        tr(
          t.lang,
          `An out-the-door number includes taxes, title and fees that a specialist has to work up for you, so I'll pass this ${[st.pageVehicle.year, st.pageVehicle.make, st.pageVehicle.model].filter(Boolean).join(' ') || 'vehicle'} to the sales team.`,
          `Un precio final incluye impuestos, título y cargos que un especialista tiene que preparar, así que pasaré este ${[st.pageVehicle.year, st.pageVehicle.make, st.pageVehicle.model].filter(Boolean).join(' ') || 'vehículo'} al equipo de ventas.`,
        ),
      );
      return;
    }
    if (!v) {
      if ((await this.cap(t, 'leadCapture')).allowed)
        this.wantSpecialist(t, 'otd');
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Happy to get you an out-the-door number — which vehicle is it for?',
          'Con gusto le consigo el precio final — ¿para qué vehículo es?',
        ),
        3,
      );
      return;
    }
    if (!isCustomerSellable(v)) {
      t.answers.push(
        tr(
          t.lang,
          `The ${vehicleLabel(v)} isn't showing as available anymore, so I can't quote it.`,
          `El ${vehicleLabel(v)} ya no aparece disponible, así que no puedo cotizarlo.`,
        ),
      );
      return;
    }
    st.selectedVin = v.vin;
    st.selectedLabel = vehicleLabel(v, true);
    st.selectedStock = v.stock ?? undefined;
    st.selectedStatus = v.status ?? undefined;
    t.toolCount += 1;
    await this.attachVehicleEvidence(t, [v]);
    const policy = await this.getPolicy(t);
    const est = estimateOutTheDoor({ price: v.price, policy });
    // A payment estimate is not a decision to finance; only an explicit choice counts.
    const method =
      st.otd?.paymentMethod ??
      (st.payment.leaseOrPurchase === 'lease'
        ? 'LEASE'
        : st.finance?.creditLinkOffered ||
            st.signals.includes('finance_interest')
          ? 'FINANCE'
          : 'UNDECIDED');
    const label = vehicleLabel(v, true);
    if ((await this.cap(t, 'leadCapture')).allowed)
      this.wantSpecialist(t, 'otd');
    if (!(await this.cap(t, 'leadCapture')).allowed) {
      // Without lead capture we can still show a verified estimate, but can't route a request.
      if (!est.computable) {
        t.answers.push(
          tr(
            t.lang,
            "I can't put together an exact out-the-door total from here — the sales team can give you one.",
            'No puedo armar un precio final exacto desde aquí — el equipo de ventas se lo puede dar.',
          ),
        );
        return;
      }
    }
    const quote = await this.quotes.upsertForConversation({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      vehicleVin: v.vin,
      vehicleLabel: label,
      paymentMethod: method,
      registrationZip: st.otd?.zip ?? null,
      estimateShown: est.computable
        ? {
            lines: est.lines,
            total: est.total,
            assumptions: est.assumptions,
            policyVersion: est.policyVersion,
          }
        : null,
      missingInputs: est.computable ? [] : est.missingInputs,
      customer: {
        name: this.customerName(t),
        phone: st.contact.phone,
        email: st.contact.email,
      },
    });
    const first = !st.otd?.requestId;
    st.otd = {
      ...st.otd,
      requestId: quote.id,
      vin: v.vin,
      paymentMethod: method,
      estimated: est.computable,
    };
    this.signal(t, 'quote_requested');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'otd_quote_requested',
      { computable: est.computable, method },
      t.s.externalKey,
    );
    t.sources.add('dealer_pricing_policy');
    t.cards.push({
      kind: 'otd_quote',
      id: quote.id,
      vin: v.vin,
      vehicleLabel: label,
      status: est.computable ? 'estimate' : 'requested',
      paymentMethod: method,
      lines: est.computable ? est.lines : [],
      total: est.computable ? est.total : null,
      assumptions: est.computable ? est.assumptions : [],
      missingInputs: est.computable ? [] : est.missingInputs,
      preliminary: true,
    });
    if (
      method === 'CASH' &&
      (t.u.entities.leaseOrPurchase === 'cash' ||
        t.u.entities.policyTopic === 'cash_vs_finance')
    )
      t.answers.push(
        tr(
          t.lang,
          'Paying cash works — no credit application needed for a quote.',
          'Pagar de contado está perfecto — no necesita solicitud de crédito para una cotización.',
        ),
      );
    if (est.computable) {
      t.narration.push(
        tr(
          t.lang,
          `Here's a preliminary out-the-door estimate for the ${label}: about ${money(est.total)}, itemized below using the dealership's verified tax and fees for ${est.jurisdiction} registration.`,
          `Este es un estimado preliminar del precio final del ${label}: unos ${money(est.total)}, desglosado con los impuestos y cargos verificados de la agencia para registro en ${est.jurisdiction}.`,
        ),
      );
      t.narration.push(
        tr(
          t.lang,
          "It's not a written offer — the team will confirm it in writing.",
          'No es una oferta por escrito — el equipo la confirmará por escrito.',
        ),
      );
      t.facts.push(
        `OTD estimate (verified inputs only): ${money(est.total)} for ${v.vin}`,
      );
    } else {
      // Say what IS known (the advertised price) and exactly what is NOT, then the next step.
      const missing = est.missingInputs;
      const NAMES: Record<string, [string, string]> = {
        verified_price: [
          'an advertised price on file',
          'un precio anunciado registrado',
        ],
        tax_rate: [
          'the sales tax for where it’s registered',
          'el impuesto según dónde se registre',
        ],
        doc_fee: [
          'the dealership’s documentation fee',
          'el cargo de documentación de la agencia',
        ],
        title_registration: [
          'title and registration fees',
          'los cargos de título y registro',
        ],
        jurisdiction: ['the registration location', 'el lugar de registro'],
        out_of_state_registration: [
          'out-of-state registration rules',
          'las reglas de registro fuera del estado',
        ],
      };
      const list = (lang: 'en' | 'es') => {
        const items = missing
          .filter((m) => m !== 'jurisdiction' || !missing.includes('tax_rate'))
          .map((m) => (NAMES[m] ?? [m, m])[lang === 'en' ? 0 : 1]);
        const and = lang === 'en' ? ' and ' : ' y ';
        return items.length > 1
          ? `${items.slice(0, -1).join(', ')}${and}${items[items.length - 1]}`
          : (items[0] ?? '');
      };
      const priceFact =
        v.price && v.price > 0
          ? tr(
              t.lang,
              `The advertised price on the ${label} is ${money(v.price)}${v.simulated ? ' (demo figure)' : ''}.`,
              `El precio anunciado del ${label} es ${money(v.price)}${v.simulated ? ' (cifra de demostración)' : ''}.`,
            )
          : '';
      const missingMsg = tr(
        t.lang,
        `For the full out-the-door number I still need ${list('en')} — I won’t guess those, so I’ve saved a written-quote request for the sales team to fill in.`,
        `Para el precio final completo todavía falta ${list('es')} — no voy a adivinarlos, así que guardé una solicitud de cotización por escrito para el equipo de ventas.`,
      );
      if (first) {
        t.answers.push(priceFact ? `${priceFact} ${missingMsg}` : missingMsg);
      } else {
        t.narration.push(
          e.zip
            ? tr(
                t.lang,
                `Got it — I added registration ZIP ${e.zip} to your quote request.`,
                `Listo — agregué el código postal ${e.zip} a su solicitud.`,
              )
            : tr(
                t.lang,
                `Your out-the-door request on the ${label} is already saved with the sales team${v.price ? ` (advertised price ${money(v.price)})` : ''}. It still needs ${list('en')} before there’s an exact total.`,
                `Su solicitud de precio final del ${label} ya está guardada${v.price ? ` (precio anunciado ${money(v.price)})` : ''}. Aún falta ${list('es')} para tener el total exacto.`,
              ),
        );
      }
      if (!st.otd?.zip)
        this.ask(
          t,
          'otd_zip',
          st.otd?.registrationPlace
            ? tr(
                t.lang,
                `I've noted ${st.otd.registrationPlace}. Sales tax still depends on the registration ZIP, and that rate isn't verified here, so I won't guess it. What's the ZIP?`,
                `Anoté ${st.otd.registrationPlace}. El impuesto depende del código postal y esa tasa no está verificada, así que no la adivino. ¿Cuál es el código postal?`,
              )
            : tr(
                t.lang,
                "What ZIP code would you register it in? That's what sets the taxes and fees.",
                '¿En qué código postal lo registraría? Eso define impuestos y cargos.',
              ),
          4,
        );
    }
    if (
      method !== 'CASH' &&
      !st.finance?.creditLinkOffered &&
      !t.handled.has('CREDIT_APPLICATION') &&
      first
    ) {
      const res = await this.credit.resolve(t.tenantId, t.locationId);
      if (res.available)
        this.ask(
          t,
          'confirm_credit_link',
          tr(
            t.lang,
            'If you plan to finance, I can also pull up the secure credit application — totally optional.',
            'Si piensa financiar, también le puedo mostrar la solicitud de crédito segura — es opcional.',
          ),
          6,
        );
    }
  }

  // ───────────────────────────────────────── conversation

  /**
   * Social turns ("hi", "how are you", "pretty good, you?", "thanks", "just looking",
   * "are you a bot?"). Pure social messages get a warm, varied, honest reply with no sales
   * menu; social words attached to a real request only set a brief opener.
   */
  private async handleSocial(t: Turn) {
    const st = t.st;
    const acts = t.u.entities.social ?? [];
    const strength = t.u.entities.socialStrength ?? 0;
    const L = t.lang;
    const recent = [
      ...st.recentOpeners,
      ...(st.lastReplySig ? [st.lastReplySig] : []),
    ];
    const line = (k: Parameters<typeof socialLine>[0]) =>
      socialLine(k, L, recent, this.seed(t, k));
    const taskIntents = t.u.intents.filter(
      (i) =>
        !['SMALL_TALK', 'GREETING', 'AFFIRM', 'DECLINE', 'UNKNOWN'].includes(
          i.intent,
        ),
    );
    const greeted = !!st.social?.greeted;
    st.social = { ...st.social, greeted: true };
    if (
      taskIntents.length &&
      !acts.includes('identity') &&
      !acts.includes('name_question') &&
      !acts.includes('origin_question')
    ) {
      // Light touch: a short opener, then the real answer.
      if (acts.includes('greeting') || acts.includes('how_are_you'))
        t.socialPrefix = acts.includes('how_are_you')
          ? tr(L, 'Doing well, thanks!', '¡Muy bien, gracias!')
          : greeted
            ? undefined
            : this.pick(
                t,
                L === 'es' ? ['¡Hola!'] : ['Hi there!', 'Hey!', 'Hi!'],
                'hi',
              );
      else if (acts.includes('thanks'))
        t.socialPrefix = tr(L, "You're welcome!", '¡Con gusto!');
      return;
    }
    if (acts.includes('name_question')) return this.handleWhoWeAre(t, 'name');
    if (acts.includes('origin_question'))
      return this.handleWhoWeAre(t, 'origin');
    if (acts.includes('identity')) return void t.answers.push(line('identity'));
    if (acts.includes('farewell')) return void t.answers.push(line('farewell'));
    if (acts.includes('how_are_you')) {
      st.social.askedHowAreYou = true;
      const hi =
        acts.includes('greeting') && !greeted ? tr(L, 'Hey! ', '¡Hola! ') : '';
      // Already asked about their day → don't ask again; move the conversation forward.
      return void t.answers.push(
        `${hi}${line(greeted ? 'wellbeingAskBack' : 'howAreYou')}`,
      );
    }
    if (acts.includes('reply_wellbeing_ask_back'))
      return void t.answers.push(line('wellbeingAskBack'));
    if (acts.includes('reply_wellbeing')) {
      const low =
        /\b(tired|busy|meh|so so|not (?:good|great)|rough|long day|cansad)/i.test(
          t.message,
        );
      return void t.answers.push(
        line(low ? 'wellbeingLow' : 'wellbeingPositive'),
      );
    }
    if (acts.includes('browsing')) {
      st.social.browsing = true;
      return void t.answers.push(line('browsing'));
    }
    if (acts.includes('thanks')) {
      t.answers.push(line('thanks'));
      // Only when they were in the middle of something does a gentle pointer help.
      if (
        strength >= 0.6 &&
        st.selectedVin &&
        !st.appointment &&
        !st.payment.lastEstimate
      )
        this.ask(t, 'none', this.salesNextStep(t) ?? '', 9);
      return;
    }
    if (acts.includes('greeting')) {
      if (st.department === 'service' || st.department === 'parts')
        return this.handleGreeting(t);
      return void t.answers.push(
        greeted
          ? `${line('greetingAgain')} ${tr(L, 'What can I help with?', '¿En qué le ayudo?')}`
          : await this.greetingLine(t, 'greetingFirst'),
      );
    }
    if (acts.includes('compliment'))
      return void t.answers.push(line('compliment'));
    if (acts.includes('laughter')) return void t.answers.push(line('laughter'));
    if (acts.includes('apology')) return void t.answers.push(line('apology'));
  }

  /** "I want to buy a car" — discovery, not a menu. */
  private handleShoppingStart(t: Turn) {
    const st = t.st;
    st.department = 'sales';
    st.social = { ...st.social, browsing: false };
    if (st.criteria.model && st.visibleVins.length) {
      t.answers.push(
        tr(
          t.lang,
          `Still thinking about the ${st.criteria.model}, or open to other ideas?`,
          `¿Sigue pensando en el ${st.criteria.model}, o abierto a otras ideas?`,
        ),
      );
      return;
    }
    t.answers.push(
      socialLine(
        'shoppingStart',
        t.lang,
        st.recentOpeners,
        this.seed(t, 'shop'),
      ),
    );
  }

  // ───────────────────────────────────────── appointments

  private apptLabel(
    t: Turn,
    a: {
      requestedDate: string | null;
      requestedTime: string | null;
      type: string;
    },
  ) {
    const d = dateLabel(a.requestedDate, t.lang);
    const time = a.requestedTime ?? '';
    const tm = /^(morning|afternoon|evening)$/.test(time)
      ? tr(
          t.lang,
          `${time}`,
          {
            morning: 'por la mañana',
            afternoon: 'por la tarde',
            evening: 'por la noche',
          }[time] as string,
        )
      : time;
    return `${d}${tm ? (/^(morning|afternoon|evening)$/.test(time) ? ` ${tm}` : tr(t.lang, ` at ${tm}`, ` a las ${tm}`)) : ''}`;
  }

  private async narrateAppointmentResult(
    t: Turn,
    res: AppointmentRequestResult,
    type: string,
    rescheduled = false,
  ) {
    if (res.status === 'incomplete') return;
    if (t.slotBooking && res.status === 'rejected') t.slotRejected = res.code;
    if (res.status === 'rejected') {
      const hours = await this.getHours(t);
      const demoPrefix = hours?.synthetic
        ? tr(
            t.lang,
            'These are simulated demo hours, not the store’s real hours — ',
            'Estos son horarios simulados de demostración, no los reales — ',
          )
        : '';
      const alts = res.alternatives
        .slice(0, 3)
        .map(
          (a) =>
            `${dateLabel(a.date, t.lang)} (${formatClock(a.open, t.lang)}–${formatClock(a.close, t.lang)})`,
        );
      if (res.code === 'closed_day') {
        const closed = tr(
          t.lang,
          `The dealership is closed ${dateLabel(res.day?.date, t.lang)}${res.day?.note ? ` (${res.day.note})` : ''}.`,
          `La agencia está cerrada el ${dateLabel(res.day?.date, t.lang)}.`,
        );
        const next = alts.length
          ? tr(
              t.lang,
              ` The next open days are ${alts.join(', ')}.`,
              ` Los próximos días abiertos son ${alts.join(', ')}.`,
            )
          : '';
        t.answers.push(`${demoPrefix}${closed}${next}`.trim());
        this.ask(
          t,
          'appointment_date',
          tr(t.lang, 'Which day works better?', '¿Qué día le funciona mejor?'),
          2,
        );
      } else if (res.code === 'outside_hours') {
        const d = res.day;
        t.answers.push(
          `${demoPrefix}${tr(
            t.lang,
            `That's outside ${dateLabel(d?.date, t.lang)} hours${d?.open != null && d?.close != null ? ` (${formatClock(d.open)}–${formatClock(d.close)})` : ''}.`,
            `Eso está fuera del horario del ${dateLabel(d?.date, t.lang)}${d?.open != null && d?.close != null ? ` (${formatClock(d.open, 'es')}–${formatClock(d.close, 'es')})` : ''}.`,
          )}`.trim(),
        );
        this.ask(
          t,
          'appointment_time',
          tr(
            t.lang,
            'What time within those hours works?',
            '¿Qué hora dentro de ese horario le funciona?',
          ),
          2,
        );
      } else if (res.code === 'in_past') {
        t.answers.push(
          tr(t.lang, 'That time has already passed.', 'Ese horario ya pasó.'),
        );
        this.ask(
          t,
          'appointment_date',
          tr(t.lang, 'What day works for you?', '¿Qué día le funciona?'),
          2,
        );
      } else {
        t.answers.push(
          tr(
            t.lang,
            "The scheduling system shows that time isn't available.",
            'El sistema de citas indica que ese horario no está disponible.',
          ),
        );
        if (alts.length)
          t.narration.push(
            tr(
              t.lang,
              `Open options: ${alts.join(', ')}.`,
              `Opciones disponibles: ${alts.join(', ')}.`,
            ),
          );
        this.ask(
          t,
          'appointment_time',
          tr(
            t.lang,
            'Would one of those work?',
            '¿Le funciona alguna de esas?',
          ),
          2,
        );
      }
      return;
    }
    const a = res.appointment;
    t.st.appointment = {
      id: a.id,
      type: a.type,
      status: a.status,
      requestedDate: a.requestedDate,
      requestedTime: a.requestedTime,
      outcome: res.outcome,
      // Remembered so the recap, the model's memory and later cards keep the demo label.
      ...(res.outcome === 'confirmed' && res.provider?.sandbox
        ? { sandbox: true }
        : {}),
    };
    // A confirmation keeps its exact wording (incl. the demo label): no model rewrite.
    if (res.outcome === 'confirmed') t.lockReply = true;
    t.st.draftAppointment = undefined;
    t.st.pending = 'none';
    t.evidence.push(
      this.evidenceSvc.forAppointment(t.tenantId, t.locationId, a),
    );
    // "Provider-confirmed" needs a CONFIRMED provider receipt; a row staff confirmed by hand
    // (no receipt) is confirmed, but never attributed to a scheduling system.
    const providerConfirmed = res.outcome === 'confirmed' && !!res.provider;
    t.sources.add(
      providerConfirmed
        ? `scheduler:${a.provider}`
        : res.outcome === 'confirmed'
          ? 'appointment_staff_confirmed'
          : 'appointment_request',
    );
    const label = this.apptLabel(t, a);
    const what =
      type === 'SERVICE'
        ? tr(t.lang, 'service visit', 'cita de servicio')
        : type === 'TEST_DRIVE'
          ? tr(t.lang, 'test drive', 'prueba de manejo')
          : tr(t.lang, 'visit', 'visita');
    if (res.outcome === 'confirmed') {
      t.narration.push(
        // A sandbox confirmation is always labelled as a demo booking.
        res.provider?.sandbox
          ? tr(
              t.lang,
              `The sandbox scheduler confirmed a ${what} ${label}. This is a demo booking, not a real appointment.`,
              `El sistema de citas de demostración confirmó su ${what} para el ${label}. Es una reserva de prueba, no una cita real.`,
            )
          : providerConfirmed
            ? tr(
                t.lang,
                `You're booked for a ${what} ${label} — the dealership's scheduling system confirmed it.`,
                `Su ${what} quedó confirmada para el ${label} — el sistema de citas de la agencia la confirmó.`,
              )
            : tr(
                t.lang,
                `You're booked for a ${what} ${label} — the dealership team confirmed it.`,
                `Su ${what} quedó confirmada para el ${label} — el equipo de la agencia la confirmó.`,
              ),
      );
    } else if (res.outcome === 'pending') {
      t.narration.push(
        tr(
          t.lang,
          `I sent a ${what} request for ${label} to the dealership's scheduler and it's waiting on confirmation.`,
          `Envié una solicitud de ${what} para el ${label} al sistema de citas y está pendiente de confirmación.`,
        ),
      );
    } else {
      t.narration.push(
        rescheduled
          ? tr(
              t.lang,
              `I've moved your ${what} request to ${label}.`,
              `Cambié su solicitud de ${what} al ${label}.`,
            )
          : tr(
              t.lang,
              `I've requested a ${what} for ${label}.`,
              `Solicité una ${what} para el ${label}.`,
            ),
      );
      t.narration.push(
        res.hoursVerified
          ? tr(
              t.lang,
              "It's a request for now — the team will confirm the exact time with you.",
              'Por ahora es una solicitud — el equipo le confirmará la hora exacta.',
            )
          : tr(
              t.lang,
              "It's a request for now, and the team will confirm the time works.",
              'Por ahora es una solicitud, y el equipo confirmará que el horario funciona.',
            ),
      );
    }
    t.cards.push({
      kind: 'appointment',
      id: a.id,
      type: a.type,
      status: a.status,
      outcome: res.outcome,
      date: a.requestedDate,
      time: a.requestedTime,
      label,
      verified: providerConfirmed,
      // sales-desk hook 5/7: rooftop/department/provider-receipt fields (flag-gated).
      ...(await this.appointmentCardExtras(t, a, res)),
    });
    this.signal(
      t,
      type === 'TEST_DRIVE'
        ? 'test_drive_requested'
        : type === 'SERVICE'
          ? 'service_request'
          : 'appointment_requested',
    );
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      rescheduled
        ? 'appointment_rescheduled'
        : type === 'SERVICE'
          ? 'service_appointment_requested'
          : 'appointment_requested',
      { outcome: res.outcome, type },
      t.s.externalKey,
    );
    if (!t.st.contact.firstName) {
      this.ask(
        t,
        'contact_name',
        tr(t.lang, 'Who should they ask for?', '¿A nombre de quién la dejo?'),
        3,
      );
    } else if (!t.st.contact.phone && !t.st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "What's the best number or email to confirm with you?",
          '¿Cuál es el mejor número o correo para confirmarle?',
        ),
        3,
      );
    }
  }

  private async handleAppointment(
    t: Turn,
    type: 'SALES' | 'TEST_DRIVE' | 'SERVICE',
  ) {
    if (
      await this.capBlocked(t, type === 'SERVICE' ? 'service' : 'appointments')
    )
      return;
    if (type === 'SERVICE' && (await this.capBlocked(t, 'appointments')))
      return;
    const st = t.st;
    // Keep date/time pieces given earlier in this booking ("Friday" … "morning").
    const prior =
      st.draftAppointment &&
      (st.draftAppointment.type === type ||
        (type !== 'SERVICE' && st.draftAppointment.type !== 'SERVICE'))
        ? st.draftAppointment.when
        : undefined;
    const now = t.u.entities.when;
    if (prior && (!now || !now.date)) {
      t.u.entities.when = {
        ...prior,
        ...(now ?? {}),
        date: prior.date,
        phrase: [prior.phrase, now?.phrase].filter(Boolean).join(' '),
        inferred: prior.inferred || !!now?.inferred,
      };
    }
    // A test drive needs the car on the lot: re-read status, never trust a stale selection.
    if (type === 'TEST_DRIVE' && st.selectedVin) {
      const v = await this.inventory.getVehicleByVin(
        t.tenantId,
        st.selectedVin,
      );
      st.selectedStatus = v?.status ?? st.selectedStatus;
      if (!v || !isCustomerSellable(v)) {
        t.answers.push(
          tr(
            t.lang,
            `The ${st.selectedLabel ?? 'vehicle you picked'} isn’t showing as available anymore, so I can’t set up a test drive on it. Want me to find similar ones that are?`,
            `El ${st.selectedLabel ?? 'vehículo que eligió'} ya no aparece disponible, así que no puedo pedir una prueba de manejo. ¿Le busco similares disponibles?`,
          ),
        );
        return;
      }
      if (isListedUnit(v) && !t.handled.has('LISTED_NOTE')) {
        t.handled.add('LISTED_NOTE');
        t.answers.push(await this.listedNote(t, v));
      }
      if (v.status === 'IN_TRANSIT') {
        if (!t.handled.has('IN_TRANSIT_NOTE')) {
          t.handled.add('IN_TRANSIT_NOTE');
          t.answers.push(
            tr(
              t.lang,
              `The ${st.selectedLabel} is still in transit, so it isn’t here to drive yet. I can request a visit and the sales team will confirm it’s arrived before your time — or you could drive a similar one that’s in stock now.`,
              `El ${st.selectedLabel} sigue en tránsito, así que aún no está para manejarlo. Puedo pedir una visita y el equipo confirma que haya llegado antes de su hora — o puede manejar uno similar que sí está en inventario.`,
            ),
          );
        }
        // Recorded as a sales visit (never a test drive) with the arrival caveat for staff.
        type = 'SALES';
      }
    }
    const active =
      st.appointment &&
      ['REQUESTED', 'PENDING_CONFIRMATION', 'CONFIRMED'].includes(
        st.appointment.status,
      ) &&
      st.appointment.type === type;
    if (
      active &&
      t.u.entities.when &&
      !t.slotBooking &&
      !hasIntent(t.u, 'APPOINTMENT_RESCHEDULE')
    ) {
      return this.handleReschedule(t);
    }
    // Tell the customer about a closed day BEFORE asking anything else.
    const early = t.u.entities.when;
    if (early?.date) {
      const hours = await this.getHours(t);
      if (hours?.verified) {
        const dept = type === 'SERVICE' ? 'service' : 'sales';
        const day = StoreHoursService.resolveDay(hours, early.date, dept);
        if (day.closed) {
          st.draftAppointment = {
            type,
            serviceNeed: t.u.entities.serviceNeed ?? st.service?.need,
            when: t.u.entities.when,
          };
          return this.narrateAppointmentResult(
            t,
            {
              status: 'rejected',
              code: 'closed_day',
              day: {
                date: day.date,
                open: day.open,
                close: day.close,
                note: day.note,
              },
              alternatives: AppointmentService.nextOpenDays(
                hours,
                addDaysLocal(early.date, 1),
                dept,
              ),
              timezone: hours.timezone,
            },
            type,
          );
        }
      }
    }
    if (
      type === 'SERVICE' &&
      /\b(check engine|engine light|warning light)\b/i.test(t.message) &&
      !t.handled.has('WARNING_LIGHT_NOTE')
    ) {
      t.handled.add('WARNING_LIGHT_NOTE');
      const g = generalAnswer(t.message, t.lang);
      if (g) t.answers.push(g);
    }
    if (type === 'SERVICE') {
      const need = t.u.entities.serviceNeed ?? st.service?.need;
      st.service = { ...st.service, need };
      // Keep the shopper's sales vehicle untouched; ask which car is being serviced.
      // Only when we'd be asking something anyway: a fully specified request ("oil change
      // Friday morning") is saved first and the vehicle is collected afterwards.
      if (
        !st.service.vehicle &&
        !st.service.vin &&
        !t.u.entities.vin &&
        !t.u.entities.when?.date &&
        !st.parts?.inquiryId
      ) {
        st.draftAppointment = {
          type,
          serviceNeed: need,
          when: t.u.entities.when,
        };
        this.serviceSchedulingAsk(
          t,
          'service_vehicle',
          need
            ? tr(
                t.lang,
                `I can help with that. What vehicle are we scheduling the ${need} for? Year, make and model is plenty.`,
                `Con gusto. ¿Para qué vehículo es el ${need}? Año, marca y modelo es suficiente.`,
              )
            : tr(
                t.lang,
                'I can help with that. What vehicle are we scheduling service for?',
                'Con gusto. ¿Para qué vehículo es el servicio?',
              ),
        );
        return;
      }
      if (t.u.entities.ownVehicle && !t.handled.has('ACK_OWN_VEHICLE')) {
        t.handled.add('ACK_OWN_VEHICLE');
        const ov = t.u.entities.ownVehicle;
        const label = [ov.year, ov.make, ov.model].filter(Boolean).join(' ');
        if (label) {
          t.serviceVehicleAck = tr(
            t.lang,
            `Got it — your ${label}.`,
            `Entendido — su ${label}.`,
          );
        }
      }
      // A date/time already given is enough to save the request; the advisor asks the details.
      if (
        !need &&
        !t.u.entities.partNeed &&
        !st.parts?.inquiryId &&
        !t.u.entities.when?.date
      ) {
        st.draftAppointment = { type, when: t.u.entities.when };
        this.serviceSchedulingAsk(
          t,
          'service_need',
          tr(
            t.lang,
            'What does the vehicle need — maintenance like an oil change, or something specific you’ve noticed?',
            '¿Qué necesita el vehículo — mantenimiento como cambio de aceite, o algo específico que notó?',
          ),
        );
        return;
      }
    }
    // ── sales-desk hook 3/7: a scheduler booking needs the customer's identity first.
    if (await this.salesDeskNeedsContactFirst(t, type)) return;
    const when = t.u.entities.when;
    if (!when?.date) {
      st.draftAppointment = {
        type,
        serviceNeed: st.service?.need,
        when: t.u.entities.when,
      };
      this.serviceSchedulingAsk(
        t,
        'appointment_date',
        t.u.entities.looseTime === 'after_work'
          ? tr(
              t.lang,
              'After work works. Which day are you thinking, and about what time do you get off?',
              'Después del trabajo está bien. ¿Qué día piensa venir, y a qué hora sale más o menos?',
            )
          : tr(t.lang, 'What day works for you?', '¿Qué día le funciona?'),
      );
      return;
    }
    if (when.time === undefined && !when.partOfDay) {
      st.draftAppointment = {
        type,
        serviceNeed: st.service?.need,
        when: t.u.entities.when,
      };
      const hours = await this.getHours(t);
      const day = hours?.verified
        ? StoreHoursService.resolveDay(
            hours,
            when.date,
            type === 'SERVICE' ? 'service' : 'sales',
          )
        : null;
      const hint =
        day && !day.closed && day.open != null && day.close != null
          ? tr(
              t.lang,
              ` (open ${formatClock(day.open)}–${formatClock(day.close)})`,
              ` (abierto ${formatClock(day.open, 'es')}–${formatClock(day.close, 'es')})`,
            )
          : '';
      this.serviceSchedulingAsk(
        t,
        'appointment_time',
        tr(
          t.lang,
          `What time on ${dateLabel(`${when.date.year}-${String(when.date.month).padStart(2, '0')}-${String(when.date.day).padStart(2, '0')}`, 'en')}${hint}?`,
          `¿A qué hora el ${dateLabel(`${when.date.year}-${String(when.date.month).padStart(2, '0')}-${String(when.date.day).padStart(2, '0')}`, 'es')}${hint}?`,
        ),
        2,
      );
      return;
    }
    if (t.serviceVehicleAck) {
      t.narration.push(t.serviceVehicleAck);
      t.serviceVehicleAck = undefined;
    }
    t.toolCount += 1;
    const res = await this.appointments.request({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      leadId: st.leadId ?? null,
      type,
      when,
      vin:
        type === 'SERVICE'
          ? (st.service?.vin ?? null)
          : (st.selectedVin ?? null),
      serviceType:
        type === 'SERVICE'
          ? (st.service?.need ?? st.parts?.need ?? null)
          : null,

      customer: {
        name: this.customerName(t),
        phone: st.contact.phone,
        email: st.contact.email,
      },
      notes:
        [
          type === 'SERVICE' && st.service?.vehicle
            ? `Customer vehicle: ${[st.service.vehicle.year, st.service.vehicle.make, st.service.vehicle.model].filter(Boolean).join(' ')}`
            : null,
          st.parts?.inquiryId
            ? `Installation for parts inquiry ${st.parts.inquiryId}`
            : null,
          type === 'SALES' &&
          st.selectedVin &&
          st.selectedStatus === 'IN_TRANSIT'
            ? `Vehicle ${st.selectedVin}${st.selectedStock ? ` (stock ${st.selectedStock})` : ''} is IN TRANSIT — confirm arrival before any test drive`
            : null,
          type !== 'SERVICE' &&
          st.selectedVin &&
          st.selectedStatus === 'PENDING_RECONCILIATION'
            ? `Vehicle ${st.selectedVin}${st.selectedStock ? ` (stock ${st.selectedStock})` : ''} is LISTED in the inventory export, availability not confirmed — confirm it is on site before the visit`
            : null,
          t.u.entities.looseTime
            ? `Customer said "${t.u.entities.looseTime.replace('_', ' ')}" — confirm exact time`
            : null,
        ]
          .filter(Boolean)
          .join(' | ') || null,
      source: 'chat',
      now: referenceNow(),
      // sales-desk hook 4/7: a picked provider slot is booked idempotently per
      // (conversation, picker, slot) through the scheduling adapter.
      ...(t.slotBooking
        ? {
            idempotencyKey: t.slotBooking.idempotencyKey,
            providerSlot: {
              startUtc: t.slotBooking.startUtc,
              providerSlotId: t.slotBooking.providerSlotId,
            },
          }
        : {}),
    });
    if (res.status === 'saved' && st.parts?.inquiryId && type === 'SERVICE') {
      await this.parts.linkInstallAppointment(
        t.tenantId,
        st.parts.inquiryId,
        res.appointment.id,
      );
    }
    await this.narrateAppointmentResult(t, res, type);
  }

  private async handleReschedule(t: Turn) {
    const st = t.st;
    if (!st.appointment) {
      return this.handleAppointment(
        t,
        st.department === 'service'
          ? 'SERVICE'
          : st.selectedVin
            ? 'TEST_DRIVE'
            : 'SALES',
      );
    }
    const when = t.u.entities.when;
    if (!when?.date && when?.time === undefined && !when?.partOfDay) {
      this.ask(
        t,
        'appointment_date',
        tr(
          t.lang,
          'What day and time would you like instead?',
          '¿Qué día y hora prefiere?',
        ),
        2,
      );
      return;
    }
    // Keep the original time-of-day when only the day changes ("actually make it Saturday").
    const date =
      when.date ??
      parseIsoDate(st.appointment.requestedDate ?? '') ??
      undefined;
    let time = when.time;
    let partOfDay = when.partOfDay;
    if (time === undefined && !partOfDay && st.appointment.requestedTime) {
      if (/^(morning|afternoon|evening)$/.test(st.appointment.requestedTime))
        partOfDay = st.appointment.requestedTime as 'morning';
      else {
        const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(
          st.appointment.requestedTime,
        );
        if (m)
          time =
            ((Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0)) *
              60 +
            Number(m[2] ?? 0);
      }
    }
    t.toolCount += 1;
    const res = await this.appointments.reschedule({
      tenantId: t.tenantId,
      appointmentId: st.appointment.id,
      when: { date, time, partOfDay, phrase: when.phrase },
      source: 'chat',
    });
    t.isCorrection = true;
    await this.narrateAppointmentResult(t, res, st.appointment.type, true);
  }

  private async handleCancel(t: Turn) {
    const st = t.st;
    if (!st.appointment) {
      t.answers.push(
        tr(
          t.lang,
          "I don't see an appointment request from this chat to cancel.",
          'No veo una solicitud de cita en este chat para cancelar.',
        ),
      );
      return;
    }
    t.toolCount += 1;
    await this.appointments.cancel({
      tenantId: t.tenantId,
      appointmentId: st.appointment.id,
      reason: 'customer_chat',
      source: 'chat',
    });
    st.appointment = { ...st.appointment, status: 'CANCELLED' };
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'appointment_canceled',
      {},
      t.s.externalKey,
    );
    t.narration.push(
      tr(
        t.lang,
        "Done — I've canceled that appointment request.",
        'Listo — cancelé esa solicitud de cita.',
      ),
    );
  }

  private async handleAmenity(t: Turn) {
    const amen = t.u.entities.amenity ?? 'shuttle';
    t.st.service = { ...t.st.service, amenityAsked: amen };
    const loc = t.locationId
      ? await this.prisma.location.findFirst({
          where: { id: t.locationId, tenantId: t.tenantId },
          select: { serviceAmenities: true },
        })
      : null;
    const cfg = (loc?.serviceAmenities ?? null) as Record<
      string,
      unknown
    > | null;
    const verifiedAt =
      typeof cfg?.verifiedAt === 'string' ? cfg.verifiedAt : null;
    const val = cfg && verifiedAt ? cfg[amen] : undefined;
    const name = {
      shuttle: tr(t.lang, 'a shuttle', 'servicio de transporte'),
      loaner: tr(t.lang, 'loaner vehicles', 'autos de cortesía'),
      rideshare: tr(t.lang, 'rideshare credits', 'traslados'),
      wifi: 'Wi-Fi',
      wait: tr(t.lang, 'a waiting area', 'sala de espera'),
    }[amen];
    if (val === true) {
      t.evidence.push(
        this.evidenceSvc.verifiedConfig(
          t.tenantId,
          t.locationId,
          'service_amenity',
          true,
          'location.serviceAmenities',
          verifiedAt,
        ),
      );
      t.answers.push(
        tr(
          t.lang,
          `Yes — the service department offers ${name}.`,
          `Sí — el departamento de servicio ofrece ${name}.`,
        ),
      );
    } else if (val === false) {
      t.evidence.push(
        this.evidenceSvc.verifiedConfig(
          t.tenantId,
          t.locationId,
          'service_amenity',
          false,
          'location.serviceAmenities',
          verifiedAt,
        ),
      );
      t.answers.push(
        tr(
          t.lang,
          `The service department doesn't list ${name}.`,
          `El departamento de servicio no ofrece ${name}.`,
        ),
      );
    } else {
      t.evidence.push(
        this.evidenceSvc.unverified(
          t.tenantId,
          t.locationId,
          'service_amenity',
          'Not configured by the dealership.',
        ),
      );
      t.answers.push(
        tr(
          t.lang,
          `I can't confirm ${name} from here.`,
          `No puedo confirmar ${name} desde aquí.`,
        ),
      );
      if (t.st.appointment?.id) {
        await this.prisma.appointment.updateMany({
          where: { id: t.st.appointment.id, tenantId: t.tenantId },
          data: { transportation: `customer asked about ${amen} (unverified)` },
        });
        t.narration.push(
          tr(
            t.lang,
            "I've added a note to your request so the service advisor can let you know.",
            'Agregué una nota a su solicitud para que el asesor de servicio le informe.',
          ),
        );
      } else {
        t.narration.push(
          tr(
            t.lang,
            'The service team can let you know when they confirm your visit.',
            'El equipo de servicio le puede informar al confirmar su visita.',
          ),
        );
      }
    }
  }

  private async handleServiceStatus(t: Turn) {
    if (await this.capBlocked(t, 'service')) return;
    t.evidence.push(
      this.evidenceSvc.unverified(
        t.tenantId,
        t.locationId,
        'repair_order_status',
        'No authorized DMS repair-order lookup is configured.',
      ),
    );
    t.answers.push(
      tr(
        t.lang,
        "I can't look up repair status from here yet.",
        'Todavía no puedo consultar el estado de la reparación desde aquí.',
      ),
    );
    this.ask(
      t,
      'confirm_handoff',
      tr(
        t.lang,
        'Want me to have your service advisor reach out with an update?',
        '¿Quiere que su asesor de servicio le contacte con una actualización?',
      ),
      3,
    );
  }

  // ───────────────────────────────────────── parts

  private async handleParts(t: Turn) {
    if (await this.capBlocked(t, 'parts')) return;
    const st = t.st;
    const e = t.u.entities;
    const vin = e.vin ?? st.parts?.vin;
    st.parts = {
      ...st.parts,
      need: e.partNeed ?? st.parts?.need,
      vin,
      partNumber: e.partNumber ?? st.parts?.partNumber,
      vehicle: e.ownVehicle
        ? e.ownVehicle
        : e.vehicle?.model
          ? {
              year: e.vehicle.year,
              make: e.vehicle.make,
              model: e.vehicle.model,
            }
          : (st.parts?.vehicle ?? st.service?.vehicle),
    };
    t.toolCount += 1;
    const isNewInquiry = !st.parts.inquiryId;
    const inquiry = await this.parts.upsertForConversation({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      description: redactCreditSensitive(t.message),
      partNumber: st.parts.partNumber,
      suspectedPart: st.parts.need ?? null,
      vin,
      vehicle: st.parts.vehicle,
      preferredAction: /\b(install|put (?:them|it) on)\b/i.test(t.message)
        ? 'INSTALL'
        : /\b(how much|price|cost|quote)\b/i.test(t.message)
          ? 'QUOTE'
          : 'INFO',
      customer: {
        name: this.customerName(t),
        phone: st.contact.phone,
        email: st.contact.email,
      },
    });
    st.parts.inquiryId = inquiry.id;
    this.signal(t, 'parts_request');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'parts_request_submitted',
      { hasVin: !!vin, hasPartNumber: !!st.parts.partNumber },
      t.s.externalKey,
    );
    for (const f of [
      'parts_fitment',
      'parts_price',
      'parts_availability',
    ] as const) {
      t.evidence.push(
        this.evidenceSvc.unverified(
          t.tenantId,
          t.locationId,
          f,
          'Verified by the parts team or an authorized parts provider only.',
        ),
      );
    }
    const what = st.parts.need ?? tr(t.lang, 'that part', 'esa pieza');
    const forVeh = st.parts.vehicle?.model
      ? tr(
          t.lang,
          ` for your ${vehicleLabel(st.parts.vehicle)}`,
          ` para su ${vehicleLabel(st.parts.vehicle)}`,
        )
      : '';
    const wasExisting =
      !!st.parts.inquiryId &&
      st.parts.inquiryId === inquiry.id &&
      !isNewInquiry;
    if (wasExisting && e.vin) {
      t.narration.push(
        tr(
          t.lang,
          'Thanks — I added the VIN to your parts request.',
          'Gracias — agregué el VIN a su solicitud de refacciones.',
        ),
      );
    } else if (!wasExisting) {
      const askedPrice = /\b(how much|price|cost|quote|cu[aá]nto)\b/i.test(
        t.message,
      );
      t.answers.push(
        askedPrice
          ? tr(
              t.lang,
              `I've started a parts request for ${what}${forVeh}, and I can't quote a price or confirm fitment here — that depends on the exact part for your VIN`,
              `Inicié una solicitud de refacciones para ${what}${forVeh}, y no puedo dar precio ni confirmar compatibilidad aquí — depende de la pieza exacta para su VIN`,
            )
          : tr(
              t.lang,
              `I've started a parts request for ${what}${forVeh}. The parts team confirms fitment, price, and availability before anything is ordered.`,
              `Inicié una solicitud de refacciones para ${what}${forVeh}. El equipo de refacciones confirma compatibilidad, precio y disponibilidad antes de ordenar.`,
            ),
      );
    }
    const askedPrice = /\b(how much|price|cost|quote|cu[aá]nto)\b/i.test(
      t.message,
    );
    if (wasExisting && askedPrice)
      t.answers.push(
        tr(
          t.lang,
          "I can't quote a price or confirm fitment here — that depends on the exact part for your VIN. Installed price through service is also separate from the part price.",
          'No puedo dar precio ni confirmar compatibilidad aquí — depende de la pieza exacta para su VIN. El precio instalado en servicio es aparte del precio de la pieza.',
        ),
      );
    t.cards.push({
      kind: 'parts',
      id: inquiry.id,
      status: inquiry.status,
      fitmentVerified: false,
      priceVerified: false,
      availabilityVerified: false,
      etaVerified: false,
      needsVin: !vin && !st.parts.partNumber,
    });
    if (!vin && !st.parts.partNumber) {
      this.ask(
        t,
        'parts_vin',
        tr(
          t.lang,
          "Could you share the 17-character VIN? It's how the parts team confirms the right part.",
          '¿Me comparte el VIN de 17 caracteres? Así el equipo confirma la pieza correcta.',
        ),
        2,
      );
    } else if (!t.st.appointment && (await this.cap(t, 'service')).allowed) {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'Would you like it installed? I can request a service appointment too.',
          '¿Le gustaría que se la instalen? También puedo solicitar una cita de servicio.',
        ),
        6,
      );
    } else if (!st.contact.phone && !st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "What's the best number or email for the parts team to reach you?",
          '¿Cuál es el mejor número o correo para que el equipo le contacte?',
        ),
        5,
      );
    }
  }

  // ───────────────────────────────────────── info

  private async handleHours(t: Turn) {
    if (t.u.entities.askPhone) {
      // One verified number per store (the location record) — never a guessed department line.
      const phone = await this.locationPhone(t);
      if (phone) {
        t.sources.add('location_record');
        t.answers.push(
          tr(
            t.lang,
            `You can reach the dealership at ${phone}.`,
            `Puede comunicarse con la agencia al ${phone}.`,
          ),
        );
      } else {
        t.answers.push(
          tr(
            t.lang,
            'I don’t have a verified phone number on file for this store yet, so I won’t guess one.',
            'Aún no tengo un teléfono verificado para esta agencia, así que no voy a adivinar uno.',
          ),
        );
        this.ask(
          t,
          'confirm_handoff',
          tr(
            t.lang,
            'Want me to have someone from the team reach out to you instead?',
            '¿Quiere que alguien del equipo se comunique con usted?',
          ),
          6,
        );
      }
      if (!/\b(hours|open|close|horario)\b/i.test(t.message)) return;
    }
    const hours = await this.getHours(t);
    const dept =
      t.st.department === 'service'
        ? 'service'
        : t.st.department === 'parts'
          ? 'parts'
          : 'store';
    t.evidence.push(this.evidenceSvc.forHours(t.tenantId, t.locationId, hours));
    if (!hours?.verified) {
      t.answers.push(
        tr(
          t.lang,
          "I don't have verified hours for this location yet.",
          'Aún no tengo horarios verificados para esta ubicación.',
        ),
      );
      const phone = await this.locationPhone(t);
      if (phone)
        t.narration.push(
          tr(
            t.lang,
            `The store can confirm at ${phone}.`,
            `La agencia puede confirmar al ${phone}.`,
          ),
        );
      return;
    }
    t.sources.add('location_store_hours');
    const summary = StoreHoursService.summarize(hours, dept, t.lang)!;
    const open = StoreHoursService.isOpenAt(hours, new Date(), dept);
    const deptName =
      dept === 'service'
        ? tr(t.lang, 'Service', 'Servicio')
        : dept === 'parts'
          ? tr(t.lang, 'Parts', 'Refacciones')
          : null;
    const now =
      open.open && open.closesAt != null
        ? tr(
            t.lang,
            `Open now until ${formatClock(open.closesAt)}.`,
            `Abierto ahora hasta las ${formatClock(open.closesAt, 'es')}.`,
          )
        : open.nextOpen
          ? tr(
              t.lang,
              `Closed right now — opens ${dateLabel(open.nextOpen.date, 'en')} at ${formatClock(open.nextOpen.open)}.`,
              `Cerrado ahora — abre el ${dateLabel(open.nextOpen.date, 'es')} a las ${formatClock(open.nextOpen.open, 'es')}.`,
            )
          : '';
    const demo = hours.synthetic
      ? tr(
          t.lang,
          'These are simulated demo hours, not the store’s real hours — ',
          'Estos son horarios simulados de demostración, no los reales — ',
        )
      : '';
    t.answers.push(
      `${demo}${deptName ? `${deptName}: ` : ''}${summary}. ${now}`.trim(),
    );
    t.cards.push({
      kind: 'hours',
      summary: hours.synthetic
        ? `${tr(t.lang, 'Demo hours', 'Horario demo')} · ${summary}`
        : summary,
      openNow: open.known ? open.open : null,
      timezone: hours.timezone,
    });
  }

  private async handleHold(t: Turn) {
    if (!t.st.selectedVin) {
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which vehicle would you like held?',
          '¿Qué vehículo quiere apartar?',
        ),
        3,
      );
      return;
    }
    if (await this.capBlocked(t, 'handoff')) return;
    this.signal(t, 'hold_requested');
    t.toolCount += 1;
    const { escalation, notified, queued } = await this.escalations.create({
      tenantId: t.tenantId,
      locationId: t.locationId,
      externalKey: t.s.externalKey,
      reason: `Hold request for VIN ${t.st.selectedVin}`,
      urgency: EscalationUrgency.HIGH,
      summary: `Customer asked to hold ${t.st.selectedVin}. Holds are staff-only; inventory status unchanged.`,
      metadata: { vin: t.st.selectedVin },
    });
    t.st.handoff = { escalationId: escalation.id, notified, queued };
    t.answers.push(
      tr(
        t.lang,
        "I can't place a hold from chat — only the sales team can do that.",
        'No puedo apartar el vehículo desde el chat — solo el equipo de ventas puede hacerlo.',
      ),
    );
    t.narration.push(
      notified
        ? tr(
            t.lang,
            "I've sent them your request to hold it.",
            'Ya les envié su solicitud para apartarlo.',
          )
        : tr(
            t.lang,
            "I've logged your request to hold it for the sales team.",
            'Registré su solicitud para apartarlo para el equipo de ventas.',
          ),
    );
    if (!t.st.contact.phone && !t.st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "What's the best number or email for them to confirm with you?",
          '¿Cuál es el mejor número o correo para confirmarle?',
        ),
        2,
      );
    }
  }

  private async handleVehicleQuestion(t: Turn) {
    const ref = await this.resolveVehicleReference(t);
    let v = ref.v;
    // "Is that good?" refers to the vehicle we just estimated, even if nothing was "selected".
    if (!v && t.u.entities.assessment && t.st.payment.lastEstimate)
      v =
        (await this.inventory.getVehicleByVin(
          t.tenantId,
          t.st.payment.lastEstimate.vin,
        )) ?? undefined;
    if (!v && t.u.entities.priceQuestion && t.st.visibleVins.length > 1) {
      const shown = (
        await this.inventory.getVehiclesByVin(t.tenantId, t.st.visibleVins)
      ).slice(0, 4);
      if (shown.length) {
        t.sources.add('inventory_feed');
        const demo = shown.some((x) => x.simulated)
          ? tr(t.lang, ' (demo figures)', ' (cifras de demostración)')
          : '';
        t.answers.push(
          tr(t.lang, 'Here’s what they’re listed at', 'Estos son sus precios') +
            demo +
            ': ' +
            shown
              .map(
                (x) =>
                  `${vehicleLabel(x, true)} — ${x.price ? money(x.price) : tr(t.lang, 'no price on file', 'sin precio registrado')}`,
              )
              .join('; ') +
            '.',
        );
        this.ask(
          t,
          'vehicle_choice',
          tr(
            t.lang,
            'Which one should we look at more closely?',
            '¿Cuál vemos más de cerca?',
          ),
          3,
        );
        return;
      }
    }
    if (!v) {
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which vehicle are you asking about?',
          '¿Sobre qué vehículo pregunta?',
        ),
        4,
      );
      return;
    }
    await this.attachVehicleEvidence(t, [v]);
    const m = t.message.toLowerCase();
    if (t.u.entities.assessment) {
      const est = t.st.payment.lastEstimate;
      const bits: string[] = [];
      if (est && est.vin === v.vin)
        bits.push(
          tr(
            t.lang,
            `As a ballpark, ${money(est.monthly)}/mo is an estimate at an example ${est.apr}% rate over ${est.termMonths} months — your real payment depends on your credit, the lender’s rate and taxes and fees.`,
            `Como referencia, ${money(est.monthly)}/mes es un estimado con una tasa de ejemplo de ${est.apr}% a ${est.termMonths} meses — el pago real depende de su crédito, la tasa del prestamista e impuestos y cargos.`,
          ),
        );
      if (t.st.payment.maxMonthly && est)
        bits.push(
          est.monthly <= t.st.payment.maxMonthly
            ? tr(
                t.lang,
                `It’s within the ${money(t.st.payment.maxMonthly)}/mo you mentioned.`,
                `Está dentro de los ${money(t.st.payment.maxMonthly)}/mes que mencionó.`,
              )
            : tr(
                t.lang,
                `It’s above the ${money(t.st.payment.maxMonthly)}/mo you mentioned — more down or a longer term would lower it.`,
                `Está por encima de los ${money(t.st.payment.maxMonthly)}/mes que mencionó — más enganche o un plazo mayor lo bajaría.`,
              ),
        );
      if (v.price && v.msrp && v.msrp > v.price)
        bits.push(
          tr(
            t.lang,
            `On price, it’s listed ${money(v.msrp - v.price)} under its MSRP of ${money(v.msrp)}${v.simulated ? ' (demo figures)' : ''}.`,
            `En precio, está ${money(v.msrp - v.price)} por debajo de su MSRP de ${money(v.msrp)}${v.simulated ? ' (cifras de demostración)' : ''}.`,
          ),
        );
      t.sources.add('inventory_feed');
      t.answers.push(
        bits.length
          ? bits.join(' ')
          : tr(
              t.lang,
              'It depends mostly on your budget and how you’ll use it — what matters most to you?',
              'Depende sobre todo de su presupuesto y del uso que le dará — ¿qué es lo más importante para usted?',
            ),
      );
      return;
    }
    if (t.u.entities.priceQuestion) {
      // Selling price straight from inventory; never confused with MSRP, payment or OTD.
      t.st.selectedVin = v.vin;
      t.st.selectedLabel = vehicleLabel(v, true);
      t.st.selectedStock = v.stock ?? undefined;
      t.st.selectedStatus = v.status ?? undefined;
      t.sources.add('inventory_feed');
      if (!v.price) {
        t.answers.push(
          tr(
            t.lang,
            `There’s no advertised price on file for the ${t.st.selectedLabel}, so I won’t guess one — the sales team can give you the number.`,
            `No hay un precio anunciado para el ${t.st.selectedLabel}, así que no voy a adivinar — el equipo de ventas le da la cifra.`,
          ),
        );
        this.ask(
          t,
          'confirm_handoff',
          tr(
            t.lang,
            'Want me to have them reach out?',
            '¿Quiere que le contacten?',
          ),
          4,
        );
        return;
      }
      const label = v.simulated
        ? tr(
            t.lang,
            ' (demo figure — simulated inventory)',
            ' (cifra de demostración — inventario simulado)',
          )
        : '';
      const msrp =
        v.msrp && v.msrp > v.price
          ? tr(
              t.lang,
              ` MSRP is ${money(v.msrp)}.`,
              ` El MSRP es ${money(v.msrp)}.`,
            )
          : '';
      const transit =
        v.status === 'IN_TRANSIT'
          ? tr(
              t.lang,
              ' It’s marked in transit, so it isn’t on the lot yet.',
              ' Aparece en tránsito, así que aún no está en el lote.',
            )
          : '';
      t.answers.push(
        tr(
          t.lang,
          `The ${t.st.selectedLabel} is listed at ${money(v.price)}${label}.${msrp}${transit} That’s the selling price before taxes and fees.`,
          `El ${t.st.selectedLabel} tiene un precio de ${money(v.price)}${label}.${msrp}${transit} Es el precio de venta antes de impuestos y cargos.`,
        ),
      );
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'Want a monthly estimate, or the out-the-door number?',
          '¿Quiere un pago mensual estimado o el precio final?',
        ),
        4,
      );
      return;
    }
    if (t.u.entities.lotAgeQuestion) {
      t.sources.add('inventory_feed');
      const lbl = vehicleLabel(v, true);
      t.answers.push(
        v.status === 'IN_TRANSIT'
          ? tr(
              t.lang,
              `The ${lbl} isn’t on the lot yet — it’s marked in transit. I don’t have a verified arrival date, so I won’t guess one.`,
              `El ${lbl} aún no está en el lote — aparece en tránsito. No tengo una fecha de llegada verificada, así que no voy a adivinar.`,
            )
          : isListedUnit(v)
            ? tr(
                t.lang,
                `It’s listed in the store’s current inventory, but the listing doesn’t include the date it arrived, so I can’t say how long it’s been here — the sales team can tell you.`,
                `Aparece en el inventario actual de la agencia, pero el anuncio no incluye la fecha en que llegó, así que no puedo decir cuánto tiempo lleva — el equipo de ventas se lo dice.`,
              )
            : v.status === 'AVAILABLE'
              ? tr(
                  t.lang,
                  `It’s showing as in stock, but the listing doesn’t include the date it arrived, so I can’t say how long it’s been here — the sales team can tell you.`,
                  `Aparece en inventario, pero el anuncio no incluye la fecha en que llegó, así que no puedo decir cuánto tiempo lleva — el equipo de ventas se lo dice.`,
                )
              : tr(
                  t.lang,
                  `The ${lbl} isn’t showing as available right now.`,
                  `El ${lbl} no aparece disponible en este momento.`,
                ),
      );
      this.ask(
        t,
        'confirm_handoff',
        tr(
          t.lang,
          'Want me to have someone from sales confirm the details?',
          '¿Quiere que alguien de ventas le confirme los detalles?',
        ),
        6,
      );
      return;
    }
    // "Why should I buy this one?" — a pitch built only from the listing, then a fit question.
    if (
      /\bwhy (?:should|would) i\b|\bwhat makes\b|\bworth (?:it|the money|the price)\b|\bsell me\b/.test(
        m,
      )
    ) {
      const feats = (
        (v as InventoryVehicle & { features?: string[] }).features ?? []
      ).slice(0, 3);
      const points = [
        v.trim
          ? tr(t.lang, `the ${v.trim} trim`, `la versión ${v.trim}`)
          : null,
        v.drivetrain &&
        !(v.trim ?? '').toLowerCase().includes(v.drivetrain.toLowerCase())
          ? v.drivetrain
          : null,
        v.mileage != null && v.mileage < 100
          ? tr(t.lang, 'essentially new miles', 'prácticamente sin millas')
          : null,
        ...feats,
      ].filter(Boolean) as string[];
      t.sources.add('inventory_feed');
      t.answers.push(
        points.length
          ? tr(
              t.lang,
              `From the listing, here’s what it has going for it: ${points.join(', ')}${v.color ? ` — in ${v.color}` : ''}.`,
              `Según el anuncio, esto es lo que ofrece: ${points.join(', ')}${v.color ? ` — en ${v.color}` : ''}.`,
            )
          : tr(
              t.lang,
              'The listing doesn’t give me much beyond the basics, so I won’t oversell it.',
              'El anuncio no da mucho más que lo básico, así que no voy a exagerar.',
            ),
      );
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'What will you mostly use it for? That tells me whether it’s actually a good fit.',
          '¿Para qué lo usaría principalmente? Así le digo si de verdad le conviene.',
        ),
        5,
      );
      return;
    }
    const bits: string[] = [];
    if (/mileage|miles/.test(m))
      bits.push(
        v.mileage != null
          ? tr(
              t.lang,
              `It has ${v.mileage.toLocaleString('en-US')} miles.`,
              `Tiene ${v.mileage.toLocaleString('es-US')} millas.`,
            )
          : '',
      );
    if (/color/.test(m) && v.color)
      bits.push(tr(t.lang, `It's ${v.color}.`, `Es color ${v.color}.`));
    if (/engine|trim/.test(m) && (v.trim || v.engine))
      bits.push(`${v.trim ?? ''} ${v.engine ?? ''}`.trim() + '.');
    if (/available|sold|still|disponible|vendid|sigue|todav[ií]a/.test(m)) {
      const ev = t.evidence.find(
        (e) =>
          e.field === 'inventory_availability' && e.sourceRecordId === v.vin,
      );
      bits.push(
        isListedUnit(v)
          ? await this.listedNote(t, v)
          : ev?.verified
            ? tr(
                t.lang,
                "It's showing as available in the dealership's current inventory.",
                'Aparece disponible en el inventario actual de la agencia.',
              )
            : tr(
                t.lang,
                "I can't confirm it's still available — the team will double-check.",
                'No puedo confirmar que siga disponible — el equipo lo verificará.',
              ),
      );
    }
    const answered = bits.filter(Boolean);
    if (answered.length) t.answers.push(...answered);
    else {
      t.answers.push(
        tr(
          t.lang,
          "The listing doesn't include that detail, so I'd rather not guess.",
          'El anuncio no incluye ese dato, así que prefiero no adivinar.',
        ),
      );
      t.st.openQuestions = [
        ...t.st.openQuestions,
        redactCreditSensitive(t.message).slice(0, 160),
      ].slice(-5);
      this.ask(
        t,
        'confirm_handoff',
        tr(
          t.lang,
          'Want me to have someone confirm it for you?',
          '¿Quiere que alguien se lo confirme?',
        ),
        6,
      );
    }
  }

  private async handleCompare(t: Turn) {
    if (await this.capBlocked(t, 'vehicleCompare')) return;
    const rank = t.u.entities.rank;
    let vins: string[];
    if (rank && t.st.visibleVins.length >= 2) {
      // "compare the two nicest ones" → rank what's on screen by verified data only.
      const visible = await this.loadVisible(t);
      vins = this.rankVehicles(visible, rank)
        .slice(0, Math.min(rank.count ?? 2, 3))
        .map((v) => v.vin);
    } else {
      vins = [
        ...new Set([
          ...(t.st.selectedVin ? [t.st.selectedVin] : []),
          ...t.st.compareVins,
          ...t.st.visibleVins,
        ]),
      ].slice(0, 3);
    }
    if (vins.length < 2) {
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which vehicles would you like to compare?',
          '¿Qué vehículos quiere comparar?',
        ),
        4,
      );
      return;
    }
    const vs = await this.inventory.getVehiclesByVin(t.tenantId, vins);
    t.st.compareVins = vs.map((v) => v.vin);
    // Comparing means no single vehicle is chosen yet — payments then cover each of them.
    if (rank) t.st.selectedVin = undefined;
    t.vehicles = await this.withPaymentEstimates(t, vs);
    t.type = 'vehicle_compare';
    await this.attachVehicleEvidence(t, vs);
    this.signal(t, 'vehicle_compare');
    const [a, b] = vs;
    const name = (v: InventoryVehicle) =>
      [v.year, v.model, v.trim].filter(Boolean).join(' ');
    const diffs: string[] = [];
    if (a && b && a.price && b.price && a.price !== b.price) {
      const hi = a.price > b.price ? a : b;
      const lo = hi === a ? b : a;
      diffs.push(
        tr(
          t.lang,
          `the ${name(hi)} is ${money(hi.price! - lo.price!)} more than the ${name(lo)}`,
          `el ${name(hi)} cuesta ${money(hi.price! - lo.price!)} más que el ${name(lo)}`,
        ),
      );
    }
    if (
      a &&
      b &&
      a.mileage != null &&
      b.mileage != null &&
      Math.abs(a.mileage - b.mileage) > 1000
    ) {
      const less = a.mileage < b.mileage ? a : b;
      diffs.push(
        tr(
          t.lang,
          `the ${name(less)} has ${Math.abs(a.mileage - b.mileage).toLocaleString('en-US')} fewer miles`,
          `el ${name(less)} tiene ${Math.abs(a.mileage - b.mileage).toLocaleString('es-US')} millas menos`,
        ),
      );
    }
    t.narration.push(
      diffs.length
        ? tr(
            t.lang,
            `Here they are side by side. The big differences: ${diffs.join(', and ')}.`,
            `Aquí están lado a lado. Las diferencias principales: ${diffs.join(', y ')}.`,
          )
        : tr(
            t.lang,
            "Here they are side by side — I've highlighted where they actually differ.",
            'Aquí están lado a lado — resalté dónde realmente difieren.',
          ),
    );
    t.facts.push(
      `Compared: ${vs.map((v) => `${vehicleLabel(v)} ${v.price ? money(v.price) : 'no price'}`).join(' vs ')}`,
    );
    this.ask(
      t,
      'none',
      tr(
        t.lang,
        'Anything specific you want to weigh between them — price, miles, features?',
        '¿Algo en particular que quiera comparar — precio, millas, equipamiento?',
      ),
      9,
    );
  }

  private async handleKnowledge(t: Turn) {
    if (t.u.entities.policyTopic) return this.handlePolicyTopic(t);
    if (t.u.entities.managerQuestion) return this.handleManagerQuestion(t);
    if (t.u.entities.otherStore) {
      t.answers.push(
        tr(
          t.lang,
          'I can only see this store’s inventory and records — I don’t have access to other locations, so I can’t show what they have. Their own website or sales team can help with that, and I’m happy to search here.',
          'Solo puedo ver el inventario y los registros de esta agencia — no tengo acceso a otras ubicaciones. Su sitio web o su equipo de ventas le pueden ayudar, y con gusto busco aquí.',
        ),
      );
      return;
    }
    if (t.u.entities.servicePriceQuestion) {
      // Keep any booking question pending; just answer this honestly.
      t.answers.push(
        tr(
          t.lang,
          'I don’t have this store’s verified service prices, so I won’t quote a number — the service team gives you the exact price, usually when they confirm the visit.',
          'No tengo los precios de servicio verificados de esta agencia, así que no voy a dar una cifra — el equipo de servicio le da el precio exacto, normalmente al confirmar la visita.',
        ),
      );
      return;
    }
    if (
      t.u.intents.some(
        (i) =>
          i.intent === 'KNOWLEDGE_QUESTION' && i.evidence === 'whats the catch',
      )
    ) {
      t.answers.push(
        tr(
          t.lang,
          'No catch from my side — chatting here doesn’t commit you to anything. The one thing to know: prices and payments I show are estimates until the dealership puts them in writing, and nothing is booked or approved until a person confirms it.',
          'No hay trampa de mi parte — conversar aquí no le compromete a nada. Lo único: los precios y pagos que muestro son estimados hasta que la agencia los ponga por escrito, y nada queda reservado ni aprobado hasta que una persona lo confirme.',
        ),
      );
      return;
    }
    const kc = await this.cap(t, 'knowledge');
    const ctx: string[] = [];
    if (kc.allowed) {
      const hits = await this.knowledge.search({
        tenantId: t.tenantId,
        locationId: t.locationId,
        query: t.message,
        forWidget: true,
        limit: 5,
      });
      for (const h of hits)
        ctx.push(`[${h.title}]\n${h.content.slice(0, 700)}`);
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        hits.length ? 'knowledge_hit' : 'knowledge_miss',
        { count: hits.length },
        t.s.externalKey,
      );
      if (hits.length) {
        t.sources.add('knowledge_base');
        t.evidence.push(
          this.evidenceSvc.verifiedConfig(
            t.tenantId,
            t.locationId,
            'dealership_policy',
            hits.length,
            'knowledge_base',
            new Date().toISOString(),
          ),
        );
      }
    }
    t.toolCount += 1;
    const llmOff = !!(await this.capabilities.flags(t.tenantId, t.locationId))
      .llmDisabled;
    if (!ctx.length && (!this.llm.isEnabled() || llmOff)) {
      const general = generalAnswer(t.message, t.lang);
      if (general) {
        t.sources.add('general_automotive_knowledge');
        t.answers.push(general);
        return;
      }
      t.st.openQuestions = [...t.st.openQuestions, t.message].slice(-3);
      t.st.fallbacks = (t.st.fallbacks ?? 0) + 1;
      if (t.st.fallbacks > 1) {
        // Never the same "I don't have that" twice in a row: say what we CAN do from here.
        const can = t.st.selectedLabel
          ? tr(
              t.lang,
              `I can’t verify that one either. What I can do right now on the ${t.st.selectedLabel}: payments, an out-the-door quote request, or a time to come in.`,
              `Eso tampoco lo puedo verificar. Lo que sí puedo hacer ahora con el ${t.st.selectedLabel}: pagos, una cotización final o una cita.`,
            )
          : tr(
              t.lang,
              'I can’t verify that one either. I can search inventory, run payment estimates, or set up a visit or service request.',
              'Eso tampoco lo puedo verificar. Puedo buscar inventario, calcular pagos o pedir una cita o servicio.',
            );
        t.answers.push(can);
        this.ask(
          t,
          'confirm_handoff',
          tr(
            t.lang,
            'Or I can have a person answer it — want that?',
            'O puedo pedir que una persona le responda — ¿quiere?',
          ),
          6,
        );
        return;
      }
      t.answers.push(
        tr(
          t.lang,
          'That’s not something I have in the dealership’s information, so I’d rather not guess.',
          'Eso no lo tengo en la información de la agencia, y prefiero no adivinar.',
        ),
      );
      this.ask(
        t,
        'confirm_handoff',
        tr(
          t.lang,
          'Want me to have someone from the team confirm it for you?',
          '¿Quiere que alguien del equipo se lo confirme?',
        ),
        6,
      );
      return;
    }
    if (llmOff) {
      // Language model switched off: share the approved text verbatim, never improvise.
      t.answers.push(
        tr(
          t.lang,
          `Here’s what the dealership has on file: ${ctx.join(' ').slice(0, 500)}`,
          `Esto es lo que la agencia tiene registrado: ${ctx.join(' ').slice(0, 500)}`,
        ),
      );
      t.facts.push(...ctx.map((c) => c.slice(0, 300)));
      return;
    }
    let fromModel = false;
    let answer = await this.llm.answerIntelligentQuestion(t.message, ctx, {
      language: t.lang,
      tenantId: t.tenantId,
      assistantName: await this.assistantName(t),
      onModelAnswer: () => {
        fromModel = true;
      },
    });
    if (fromModel) {
      // Model-written answers pass the same grounding guard as polished replies: only claim
      // types present in the retrieved dealership documents may appear.
      const g = this.grounding.sanitizeCustomerReply({
        reply: answer,
        verifiedFacts: verifiedFactsFrom(t.evidence),
        allowedClaimTypes: detectClaimTypes(ctx.join('\n')),
      });
      if (g.sanitized) {
        this.metrics.increment('chat.grounding.sanitized');
        t.languageModel = 'discarded';
        answer = ctx.length
          ? tr(
              t.lang,
              `Here’s what the dealership has on file: ${ctx.join(' ').slice(0, 500)}`,
              `Esto es lo que la agencia tiene registrado: ${ctx.join(' ').slice(0, 500)}`,
            )
          : tr(
              t.lang,
              'That’s not something I have in the dealership’s information, so I’d rather not guess. Want me to have someone from the team confirm it for you?',
              'Eso no lo tengo en la información de la agencia, y prefiero no adivinar. ¿Quiere que alguien del equipo se lo confirme?',
            );
      } else {
        t.languageModel = 'answered';
      }
    }
    t.answers.push(stripFiller(answer));
    t.facts.push(...ctx.map((c) => c.slice(0, 300)));
  }

  private async handleTextContinuation(t: Turn) {
    const sms = await this.cap(t, 'sms');
    if (!sms.allowed) {
      t.answers.push(
        tr(
          t.lang,
          "Texting isn't set up for this dealership yet, but I can have someone call or email you.",
          'Los mensajes de texto aún no están disponibles, pero alguien le puede llamar o escribir.',
        ),
      );
      if (!t.st.contact.phone && !t.st.contact.email)
        this.ask(
          t,
          'contact_method',
          tr(
            t.lang,
            "What's the best number or email?",
            '¿Cuál es el mejor número o correo?',
          ),
          3,
        );
      return;
    }
    if (!t.st.contact.phone) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          'What mobile number should we text?',
          '¿A qué número celular le escribimos?',
        ),
        2,
      );
      return;
    }
    this.ask(
      t,
      'text_consent',
      tr(
        t.lang,
        `Just to confirm — is it OK for the dealership to text you at ${t.st.contact.phone} about this conversation? Msg & data rates may apply; reply STOP anytime.`,
        `Para confirmar — ¿está bien que la agencia le envíe mensajes al ${t.st.contact.phone} sobre esta conversación? Pueden aplicar tarifas; responda STOP para cancelar.`,
      ),
      1,
    );
  }

  private async handleContact(t: Turn) {
    const st = t.st;
    // Every open request from this conversation (a sales visit AND a service visit, say) gets
    // the contact details — only filling blanks, never overwriting what staff already have.
    const open = {
      tenantId: t.tenantId,
      conversationId: t.s.conversationId,
      status: { in: ['REQUESTED', 'PENDING_CONFIRMATION'] as never },
    };
    const name = this.customerName(t);
    if (name)
      await this.prisma.appointment.updateMany({
        where: { ...open, customerName: null },
        data: { customerName: name },
      });
    if (st.contact.phone)
      await this.prisma.appointment.updateMany({
        where: { ...open, customerPhone: null },
        data: { customerPhone: st.contact.phone },
      });
    if (st.contact.email)
      await this.prisma.appointment.updateMany({
        where: { ...open, customerEmail: null },
        data: { customerEmail: st.contact.email },
      });
    // The staff inbox item (purchase request / handoff) shows how to reach the customer.
    const escId = st.purchase?.escalationId ?? st.handoff?.escalationId;
    if (escId && (name || st.contact.phone || st.contact.email)) {
      const esc = await this.prisma.escalation.findFirst({
        where: { id: escId, tenantId: t.tenantId },
        select: { summary: true },
      });
      const line = `Contact: ${[name, st.contact.phone, st.contact.email].filter(Boolean).join(', ')}`;
      if (esc && !(esc.summary ?? '').includes(line))
        await this.prisma.escalation.updateMany({
          where: { id: escId, tenantId: t.tenantId },
          data: { summary: `${esc.summary ?? ''} | ${line}`.slice(0, 4000) },
        });
    }
    if (st.parts?.inquiryId) {
      await this.prisma.partsInquiry.updateMany({
        where: { id: st.parts.inquiryId, tenantId: t.tenantId },
        data: {
          customerName: this.customerName(t) ?? undefined,
          customerPhone: st.contact.phone ?? undefined,
          customerEmail: st.contact.email ?? undefined,
        },
      });
    }
    if (st.trade?.requestId) {
      await this.prisma.tradeRequest.updateMany({
        where: { id: st.trade.requestId, tenantId: t.tenantId },
        data: {
          customerName: this.customerName(t) ?? undefined,
          customerPhone: st.contact.phone ?? undefined,
          customerEmail: st.contact.email ?? undefined,
        },
      });
    }
    const gotLast =
      !!t.u.entities.contact?.lastName && !t.u.entities.contact?.firstName;
    const gotName = !!t.u.entities.contact?.firstName;
    const gotMethod = !!(
      t.u.entities.contact?.phone || t.u.entities.contact?.email
    );
    if (gotMethod && st.specialist && !st.specialist.promised) {
      // The lead is created (and the shopper told what happens next) in syncLead.
    } else if (gotMethod) {
      t.narration.push(
        tr(
          t.lang,
          "Thanks — I've added that so the team can reach you.",
          'Gracias — lo agregué para que el equipo le contacte.',
        ),
      );
    } else if (
      gotName &&
      st.specialist &&
      !st.specialist.promised &&
      !st.contact.lastName &&
      st.specialist.lastNameAskedTurn === undefined
    ) {
      st.specialist.lastNameAskedTurn = st.turnCount;
      this.ask(
        t,
        'contact_last_name',
        tr(
          t.lang,
          `Thanks, ${st.contact.firstName}. And your last name?`,
          `Gracias, ${st.contact.firstName}. ¿Y su apellido?`,
        ),
        3,
      );
    } else if (
      gotName &&
      st.specialist &&
      !st.specialist.promised &&
      !st.contact.phone &&
      !st.contact.email
    ) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          `Thanks, ${st.contact.firstName}. What's the best phone number or email for the specialist to reach you?`,
          `Gracias, ${st.contact.firstName}. ¿Cuál es el mejor teléfono o correo para que el especialista le contacte?`,
        ),
        3,
      );
    } else if (
      gotLast &&
      st.specialist &&
      !st.specialist.promised &&
      !st.contact.phone &&
      !st.contact.email
    ) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          "Thanks. What's the best phone number or email for the specialist to reach you?",
          'Gracias. ¿Cuál es el mejor teléfono o correo para que el especialista le contacte?',
        ),
        3,
      );
    } else if (gotName && !st.contact.phone && !st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          `Thanks, ${st.contact.firstName}. What's the best number or email to reach you?`,
          `Gracias, ${st.contact.firstName}. ¿Cuál es el mejor número o correo para contactarle?`,
        ),
        3,
      );
    } else if (gotName) {
      t.narration.push(
        tr(
          t.lang,
          `Thanks, ${st.contact.firstName}.`,
          `Gracias, ${st.contact.firstName}.`,
        ),
      );
    }
    // ── sales-desk hook 6/7: resume a booking that was waiting on contact details.
    await this.resumeDraftAfterContact(t);
  }

  private async handleAffirm(t: Turn) {
    const p = t.st.pending ?? 'none';
    t.st.pending = 'none';
    if (p === 'figure_meaning' || p === 'payment_method') {
      this.ask(
        t,
        p,
        tr(
          t.lang,
          "A yes doesn't pick one of those. Tell me which you mean in a few words.",
          'Un sí no elige una de esas opciones. Dígame cuál en pocas palabras.',
        ),
        1,
        p === 'figure_meaning' ? 'choice' : undefined,
      );
      return;
    }
    if (p === 'otd_zip') {
      this.ask(
        t,
        'otd_zip',
        tr(
          t.lang,
          "I still need the ZIP code — yes doesn't tell me which one.",
          'Aún necesito el código postal — un sí no me dice cuál.',
        ),
        2,
      );
      return;
    }
    if (p === 'confirm_credit_link') return this.handleCreditApp(t);
    if (p === 'confirm_handoff') return this.handleHandoff(t, 'request');
    if (p === 'text_consent') {
      if (!t.st.contact.phone) return;
      // A handset opt-out is only lifted from the handset (the chat cannot verify the number).
      if (
        await this.consent.handsetOptOutStands(
          t.tenantId,
          'SMS',
          t.st.contact.phone,
        )
      ) {
        this.metrics.increment('chat.text_consent.handset_opt_out_stands');
        t.narration.push(textStaysOffText(t.lang === 'es' ? 'es' : 'en'));
        return;
      }
      await this.consent.record({
        tenantId: t.tenantId,
        locationId: t.locationId,
        leadId: t.st.leadId ?? null,
        conversationExternalKey: t.s.externalKey,
        channel: 'SMS',
        endpoint: t.st.contact.phone,
        purpose: 'CONVERSATIONAL',
        granted: true,
        wording:
          'OK for the dealership to text you about this conversation? Msg & data rates may apply; reply STOP anytime.',
        wordingVersion: 'sms-continuation-v1',
        source: 'WIDGET',
      });
      t.st.contact.consentToText = true;
      this.signal(t, 'text_consent');
      t.narration.push(
        tr(
          t.lang,
          "Got it — I've saved your OK to text. The team will continue there.",
          'Listo — guardé su autorización para mensajes de texto.',
        ),
      );
      return;
    }
    if (p === 'appointment_date' || p === 'appointment_time') {
      this.ask(
        t,
        p,
        tr(
          t.lang,
          'Great — what day and time work best?',
          'Perfecto — ¿qué día y hora le funcionan?',
        ),
        2,
      );
      return;
    }
    // "Yes" means yes to the question we JUST asked — nothing else. No offer → no action.
    const offer = this.freshOffer(t);
    switch (offer?.kind) {
      case 'payment':
        return this.handlePayment(t);
      case 'otd':
        return this.handleOtd(t);
      case 'credit':
        return this.handleCreditApp(t);
      case 'handoff':
        return this.handleHandoff(t, 'request');
      case 'visit':
        return this.handleAppointment(
          t,
          t.st.selectedVin ? 'TEST_DRIVE' : 'SALES',
        );
      case 'similar':
      case 'show_vehicles':
        return this.handleSearch(t);
      case 'service':
        return this.handleAppointment(t, 'SERVICE');
      case 'discovery':
        this.ask(
          t,
          'none',
          tr(
            t.lang,
            'Great — what are you thinking? A model, a type like SUV or truck, or a budget is plenty to start.',
            'Perfecto — ¿qué tiene en mente? Un modelo, un tipo como SUV o camioneta, o un presupuesto es suficiente.',
          ),
          2,
        );
        return;
      case 'pick_vehicle':
        if (t.st.visibleVins.length === 1) return this.handleSelect(t);
        break;
      case 'adjust_payment':
        this.ask(
          t,
          'none',
          tr(
            t.lang,
            'Sure — what down payment or term should I try? For example “$5,000 down” or “60 months”.',
            'Claro — ¿qué enganche o plazo pruebo? Por ejemplo “5,000 de enganche” o “60 meses”.',
          ),
          2,
        );
        return;
    }
    // Several cars on screen and none picked: "yes" means "one of these" — ask which.
    if (!t.st.selectedVin && t.st.visibleVins.length > 1) {
      this.ask(
        t,
        'vehicle_choice',
        tr(
          t.lang,
          'Which one caught your eye? The color or trim is enough.',
          '¿Cuál le llamó la atención? El color o la versión es suficiente.',
        ),
        2,
      );
      return;
    }
    if (t.u.entities.interest) {
      if (!t.st.selectedVin && t.st.visibleVins.length === 1)
        return this.handleSelect(t);
      if (t.st.selectedLabel) {
        t.answers.push(
          tr(
            t.lang,
            `Great — the ${t.st.selectedLabel} it is.`,
            `Perfecto — el ${t.st.selectedLabel}.`,
          ),
        );
        this.ask(
          t,
          'none',
          this.salesNextStep(t) ??
            tr(
              t.lang,
              'Want the price, a monthly estimate, or to set up a time to see it?',
              '¿Quiere el precio, un pago mensual estimado o una cita para verlo?',
            ),
          3,
        );
        return;
      }
    }
    if (offer?.kind === 'choice') {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          `Happy to — which one? ${offer.text}`,
          `Con gusto — ¿cuál? ${offer.text}`,
        ),
        2,
      );
      return;
    }
    if (t.st.selectedLabel) {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          `Sure. On the ${t.st.selectedLabel}, I can run a monthly estimate, start an out-the-door quote, or set up a time to see it — which sounds good?`,
          `Claro. Con el ${t.st.selectedLabel} puedo calcular un pago mensual, pedir el precio final o una cita para verlo — ¿qué prefiere?`,
        ),
        3,
      );
      return;
    }
    t.narration.push(tr(t.lang, 'Sounds good.', 'Muy bien.'));
    this.ask(
      t,
      'none',
      tr(
        t.lang,
        'What would you like to do next?',
        '¿Qué le gustaría hacer ahora?',
      ),
      9,
    );
  }

  private handleDecline(t: Turn) {
    t.st.pending = 'none';
    t.answers.push(
      this.pick(
        t,
        t.lang === 'es'
          ? [
              'Sin problema — aquí estoy si necesita algo más.',
              'Está bien. Cuando quiera, seguimos.',
            ]
          : [
              "No problem — I'm here if you need anything else.",
              'All good. Just say the word whenever you want to pick it back up.',
              "That's fine — no pressure at all.",
            ],
        'decline',
      ),
    );
  }

  private async handleGreeting(t: Turn) {
    const dept = t.st.department;
    if (dept === 'service') {
      this.ask(
        t,
        'service_need',
        tr(
          t.lang,
          'What can I help with for your vehicle — maintenance, a repair, or something else?',
          '¿En qué le ayudo con su vehículo — mantenimiento, una reparación u otra cosa?',
        ),
        5,
      );
    } else if (dept === 'parts') {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'Which part are you looking for? A VIN or part number helps the parts team confirm fitment.',
          '¿Qué pieza busca? El VIN o número de parte ayuda a confirmar compatibilidad.',
        ),
        5,
      );
    } else if (dept === 'sales') {
      this.ask(
        t,
        'none',
        tr(
          t.lang,
          'What kind of vehicle are you shopping for?',
          '¿Qué tipo de vehículo busca?',
        ),
        5,
      );
    } else {
      t.answers.push(
        socialLine(
          'greetingFirst',
          t.lang,
          t.st.recentOpeners,
          this.seed(t, 'greet'),
        ),
      );
    }
  }

  /**
   * "How do I buy it now?" — a real purchase workflow, not a knowledge lookup:
   * resolve the exact vehicle, re-read its status, say the legitimate next step for THAT status
   * (in stock / in transit / unavailable), record a purchase-ready request staff can see, and
   * ask the one question that moves it forward (finance or cash → contact → visit).
   * Never promises holds, deposits, delivery, online contracting or completion.
   */
  private async handlePurchase(t: Turn) {
    const st = t.st;
    if (t.u.entities.bringQuestion) {
      t.answers.push(
        tr(
          t.lang,
          'Typically you’d bring your driver’s license, proof of insurance, and how you plan to pay — a down payment method, or financing details if you have them. If you’re trading in, bring the title or payoff info and all the keys. The team will confirm anything specific to this store.',
          'Normalmente se trae la licencia de manejo, comprobante de seguro y cómo piensa pagar — el método del enganche, o los datos de financiamiento si ya los tiene. Si entrega un auto a cuenta, traiga el título o los datos del saldo y todas las llaves. El equipo confirma cualquier requisito específico de la agencia.',
        ),
      );
      if (!st.selectedVin) return;
    }
    if (st.incident?.reportedNames.length) {
      t.answers.push(
        tr(
          t.lang,
          `I won't send you back to ${st.incident.reportedNames.join(', ')}. Someone else on the sales team can take the purchase from here.`,
          `No lo voy a enviar de vuelta con ${st.incident.reportedNames.join(', ')}. Otra persona del equipo de ventas puede seguir con la compra.`,
        ),
      );
    }
    if (!st.selectedVin) {
      if (
        st.incident?.reportedNames.length &&
        (await this.cap(t, 'handoff')).allowed
      ) {
        await this.escalations.appendCustomerReport({
          tenantId: t.tenantId,
          locationId: t.locationId,
          externalKey: t.s.externalKey,
          reason: 'Purchase-ready customer',
          urgency: EscalationUrgency.HIGH,
          line: `PURCHASE REQUEST: customer still wants to buy. Do not assign to reported staff (unverified): ${st.incident.reportedNames.join(', ')}`,
          metadata: {
            kind: 'purchase',
            doNotAssignTo: st.incident.reportedNames,
          },
        });
      }
      const shown = st.visibleVins.length;
      this.ask(
        t,
        'vehicle_choice',
        shown > 1
          ? tr(
              t.lang,
              'Happy to help you get started. Which of these is the one?',
              'Con gusto le ayudo a empezar. ¿Cuál de estos es?',
            )
          : tr(
              t.lang,
              'Happy to help you get started. Which vehicle are you looking to buy?',
              'Con gusto le ayudo a empezar. ¿Qué vehículo quiere comprar?',
            ),
        1,
      );
      return;
    }
    const v = await this.inventory.getVehicleByVin(t.tenantId, st.selectedVin);
    if (!v) {
      t.answers.push(
        tr(
          t.lang,
          'I can’t pull that vehicle up in the current inventory, so I won’t guess whether it’s still available.',
          'No encuentro ese vehículo en el inventario actual, así que no voy a suponer si sigue disponible.',
        ),
      );
      await this.handleHandoff(t, 'request');
      return;
    }
    st.selectedLabel = vehicleLabel(v, true);
    st.selectedStock = v.stock ?? undefined;
    st.selectedStatus = v.status ?? undefined;
    const label = st.selectedLabel;
    const stockNote =
      v.stock || v.simulated
        ? ` (${[v.stock ? `stock ${v.stock}` : null, v.simulated ? tr(t.lang, 'demo vehicle', 'vehículo de demostración') : null].filter(Boolean).join(', ')})`
        : '';
    if (!isCustomerSellable(v)) {
      t.answers.push(
        tr(
          t.lang,
          `The ${label}${stockNote} isn’t showing as available anymore, so I can’t start a purchase on it. Want me to find you similar ones that are?`,
          `El ${label}${stockNote} ya no aparece disponible, así que no puedo iniciar una compra con él. ¿Le busco opciones similares que sí estén?`,
        ),
      );
      return;
    }
    const demo = '';
    t.answers.push(
      v.status === 'IN_TRANSIT'
        ? tr(
            t.lang,
            `We can get the process started on the ${label}${stockNote}${demo}. It’s marked in transit, so the sales team needs to confirm when it arrives before anyone can drive it or take it home.`,
            `Podemos empezar el proceso del ${label}${stockNote}${demo}. Aparece en tránsito, así que el equipo de ventas tiene que confirmar cuándo llega antes de manejarlo o llevárselo.`,
          )
        : isListedUnit(v)
          ? tr(
              t.lang,
              `Let’s get it started on the ${label}${stockNote}${demo}. It’s listed in the store’s current inventory — the sales team will confirm it’s there and walk you through the paperwork.`,
              `Empecemos con el ${label}${stockNote}${demo}. Aparece en el inventario actual de la agencia — el equipo de ventas confirma que esté ahí y le guía con los papeles.`,
            )
          : tr(
              t.lang,
              `Let’s get it started on the ${label}${stockNote}${demo}. It shows as in stock — the sales team will confirm it and walk you through the paperwork.`,
              `Empecemos con el ${label}${stockNote}${demo}. Aparece en inventario — el equipo de ventas lo confirma y le guía con los papeles.`,
            ),
    );
    this.signal(t, 'purchase_ready');
    if (
      st.timeline === undefined &&
      /\b(today|now|tonight|weekend|this week|asap)\b/i.test(t.message)
    )
      st.timeline = 'this_week';

    // One purchase request per vehicle, visible in the staff inbox.
    if (st.purchase?.vin !== v.vin && (await this.cap(t, 'handoff')).allowed) {
      t.toolCount += 1;
      const pay = st.payment.leaseOrPurchase;
      const { escalation, notified, deduped } = await this.escalations.create({
        tenantId: t.tenantId,
        locationId: t.locationId,
        externalKey: t.s.externalKey,
        reason: 'Purchase-ready customer',
        urgency: EscalationUrgency.HIGH,
        summary: [
          `Customer wants to buy: ${label}`,
          `VIN ${v.vin}`,
          v.stock ? `Stock ${v.stock}` : null,
          `Inventory status: ${v.status}`,
          pay === 'cash' || pay === 'lease'
            ? `Payment: ${pay}`
            : st.signals.includes('finance_interest')
              ? 'Payment: finance'
              : 'Payment: not stated yet',
          st.timeline ? `Timeline: ${st.timeline}` : null,
          this.customerName(t) ? `Name: ${this.customerName(t)}` : null,
          st.contact.phone ? `Phone: ${st.contact.phone}` : null,
          st.contact.email ? `Email: ${st.contact.email}` : null,
          st.incident?.reportedNames.length
            ? `Do not assign to reported staff (unverified): ${st.incident.reportedNames.join(', ')}`
            : null,
          `Message: "${redactCreditSensitive(t.message).slice(0, 200)}"`,
        ]
          .filter(Boolean)
          .join(' | '),
        metadata: {
          department: 'sales',
          kind: 'purchase',
          vin: v.vin,
          stock: v.stock ?? null,
          inventoryStatus: v.status ?? null,
          leadId: st.leadId ?? null,
        },
      });
      if (deduped) {
        // One open inbox item per conversation: add the purchase to it so staff see it.
        const line = `PURCHASE REQUEST: ${label} | VIN ${v.vin}${v.stock ? ` | Stock ${v.stock}` : ''} | Status ${v.status}${st.incident?.reportedNames.length ? ` | Do not assign to reported staff (unverified): ${st.incident.reportedNames.join(', ')}` : ''}`;
        if (!(escalation.summary ?? '').includes(line))
          await this.prisma.escalation.updateMany({
            where: { id: escalation.id, tenantId: t.tenantId },
            data: {
              summary: `${escalation.summary ?? ''} | ${line}`.slice(0, 4000),
              urgency: EscalationUrgency.HIGH,
            },
          });
      }
      st.purchase = {
        vin: v.vin,
        stock: v.stock ?? undefined,
        status: v.status ?? undefined,
        escalationId: escalation.id,
        notified,
        requestedAt: new Date().toISOString(),
      };
      st.handoff = st.handoff ?? { escalationId: escalation.id, notified };
      t.conversationExtra.handoffState = notified ? 'QUEUED' : 'REQUESTED';
      t.cards.push({
        kind: 'handoff',
        state: notified ? 'notified' : 'recorded',
        escalationId: escalation.id,
      });
      t.narration.push(
        notified
          ? tr(
              t.lang,
              'I’ve sent this to the sales team as a purchase request.',
              'Envié esto al equipo de ventas como solicitud de compra.',
            )
          : tr(
              t.lang,
              'I’ve saved this as a purchase request for the sales team.',
              'Guardé esto como solicitud de compra para el equipo de ventas.',
            ),
      );
    }

    // The one question that moves it forward. "buy" alone is not a stated payment method.
    const methodStated =
      st.payment.leaseOrPurchase === 'cash' ||
      st.payment.leaseOrPurchase === 'lease' ||
      st.signals.includes('finance_interest') ||
      (!!st.otd?.paymentMethod && st.otd.paymentMethod !== 'UNDECIDED');
    if (!methodStated) {
      this.ask(
        t,
        'payment_method',
        tr(
          t.lang,
          'Are you planning to finance or pay cash?',
          '¿Piensa financiarlo o pagar de contado?',
        ),
        1,
      );
    } else if (!st.contact.phone && !st.contact.email) {
      this.ask(
        t,
        'contact_method',
        tr(
          t.lang,
          'What’s the best number or email for the sales team to reach you?',
          '¿Cuál es el mejor número o correo para que el equipo de ventas le contacte?',
        ),
        1,
      );
    } else if (!st.appointment) {
      this.ask(
        t,
        'appointment_date',
        v.status === 'IN_TRANSIT'
          ? tr(
              t.lang,
              'Want me to request a time to come in once it arrives? What day works for you?',
              '¿Quiere que pida una cita para cuando llegue? ¿Qué día le funciona?',
            )
          : tr(
              t.lang,
              'What day works for you to come in?',
              '¿Qué día le funciona para venir?',
            ),
        2,
      );
    }
  }

  /** Compact structured memory for the composer — no phone/email (privacy). */
  private memorySummary(t: Turn): string[] {
    const st = t.st;
    const m: string[] = [];
    if (st.department) m.push(`department: ${st.department}`);
    const pv = st.pageVehicle;
    if (pv) {
      const name = [pv.condition, pv.year, pv.make, pv.model, pv.trim]
        .filter(Boolean)
        .join(' ');
      const facts = [
        `VIN ${pv.vin}`,
        pv.stock ? `stock number ${pv.stock}` : null,
        typeof pv.mileage === 'number'
          ? `${pv.mileage.toLocaleString('en-US')} miles`
          : null,
        pv.color ? `colour ${pv.color}` : null,
        pv.bodyType ? `body ${pv.bodyType}` : null,
        pv.fuelType ? `fuel ${pv.fuelType}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      m.push(
        `VEHICLE PAGE THE CUSTOMER HAS OPEN on this store's website right now: ${name || 'a vehicle listing'} (${facts}). These details are the published listing as reported by that page. "This vehicle", "this one", "it" refer to this listing. It is a listing, not a live availability check: do not say it is in stock, on the lot, available or sold, and do not state its price, payment or incentives (the page shows the store's current price; you do not have it). You may answer about the model and trim from general knowledge, clearly as general information, and use the listing details above as given. Describe the listing; do not question, second-guess or speculate about how the store labelled it (for example why a low-mileage vehicle is listed as used).`,
      );
    }
    if (st.selectedLabel)
      m.push(
        `selected vehicle: ${st.selectedLabel}${st.selectedStock ? ` (stock ${st.selectedStock})` : ''}${st.selectedStatus ? `, status ${st.selectedStatus}` : ''}`,
      );
    const c = st.criteria;
    const crit = [c.model, c.bodyType, c.color].filter(Boolean).join(', ');
    if (crit) m.push(`filters from the last inventory search: ${crit}`);
    // A search filter, not the customer's budget: "anything under $20,000?" does not replace
    // "I can spend $64,000", and only the transcript holds later changes to either.
    if (c.maxPrice)
      m.push(
        `price ceiling used in the last inventory search: $${c.maxPrice.toLocaleString('en-US')} (a search filter only; the customer's own stated budget, wants and any later changes are in the transcript and take precedence)`,
      );
    if (st.payment.maxMonthly)
      m.push(`monthly budget: $${st.payment.maxMonthly}`);
    if (
      st.payment.leaseOrPurchase === 'cash' ||
      st.payment.leaseOrPurchase === 'lease'
    )
      m.push(`payment method: ${st.payment.leaseOrPurchase}`);
    const e = st.payment.lastEstimate;
    if (e)
      m.push(
        `last payment estimate: $${e.monthly}/mo, $${e.downPayment} down, ${e.termMonths} months, example ${e.apr}% APR (estimate)`,
      );
    if (st.otd?.requestId)
      m.push(
        `out-the-door quote: requested${st.otd.zip ? `, ZIP ${st.otd.zip}` : ', ZIP not given'}`,
      );
    if (st.appointment) {
      const apptLabel =
        st.appointment.status === 'CONFIRMED'
          ? st.appointment.sandbox
            ? 'SANDBOX DEMO booking (not a real appointment)'
            : 'confirmed appointment'
          : st.appointment.status === 'CANCELLED'
            ? 'canceled appointment request'
            : 'appointment request (not confirmed)';
      m.push(
        `${st.appointment.type.toLowerCase()} ${apptLabel}: ${st.appointment.requestedDate ?? ''} ${st.appointment.requestedTime ?? ''}`.trim(),
      );
    }
    if (st.service?.need || st.service?.vehicle)
      m.push(
        `service: ${st.service.need ?? 'need not stated'}${st.service.vehicle ? ` for their ${[st.service.vehicle.year, st.service.vehicle.make, st.service.vehicle.model].filter(Boolean).join(' ')}` : ''}`,
      );
    if (st.parts?.need) m.push(`parts: ${st.parts.need}`);
    if (st.trade?.model)
      m.push(
        `trade-in: ${[st.trade.year, st.trade.make, st.trade.model].filter(Boolean).join(' ')}${st.trade.mileage ? `, ${st.trade.mileage.toLocaleString('en-US')} miles` : ''}`,
      );
    if (st.finance?.creditLinkOffered)
      m.push(
        `credit application: ${st.finance.creditPreview ? 'demo preview shown' : 'link offered'} (not submitted, not approved)`,
      );
    if (st.handoff?.escalationId)
      m.push(
        `staff request: saved${st.handoff.notified ? ', delivery confirmed' : ', delivery not confirmed'}`,
      );
    if (st.contact.firstName)
      m.push(`customer first name: ${st.contact.firstName}`);
    if (st.contact.phone || st.contact.email)
      m.push('contact details: on file');
    if (st.pending) m.push(`awaiting answer to: ${st.pending}`);
    if (st.lastAsked?.key)
      m.push(`last asked: ${st.lastAsked.key} (turn ${st.lastAsked.turn})`);
    if (st.lastOffer?.text)
      m.push(`last offer: ${String(st.lastOffer.text).slice(0, 120)}`);
    return m;
  }

  /** What each card on screen shows (numbers included) so the sentence agrees with it. */
  private cardSummaries(t: Turn): string[] {
    const out: string[] = [];
    for (const v of (t.vehicles ?? []).slice(0, 6))
      out.push(
        `vehicle card: ${vehicleLabel(v, true)}${v.price ? `, $${v.price.toLocaleString('en-US')}` : ''}${v.msrp ? `, MSRP $${v.msrp.toLocaleString('en-US')}` : ''}${v.status ? `, ${v.status}` : ''}${v.simulated ? ', demo vehicle' : ''}${v.mileage != null ? `, ${v.mileage.toLocaleString('en-US')} mi` : ''}`,
      );
    for (const c of t.cards) {
      const { kind, ...rest } = c as Record<string, unknown> & { kind: string };
      for (const k of ['url', 'id', 'escalationId', 'lines', 'policyVersion'])
        delete (rest as Record<string, unknown>)[k];
      out.push(`${kind} card: ${JSON.stringify(rest).slice(0, 400)}`);
    }
    return out;
  }

  /** The offer from the immediately preceding assistant turn, if still current. */
  private freshOffer(t: Turn) {
    const o = t.st.lastOffer;
    return o && o.turn === t.st.turnCount ? o : undefined;
  }

  /** Tenant/location display name for the assistant (configured branding, never hard-coded). */
  private async assistantName(t: Turn): Promise<string> {
    const [tenant, loc] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: t.tenantId },
        select: { publicConfig: true },
      }),
      t.locationId
        ? this.prisma.location.findFirst({
            where: { id: t.locationId, tenantId: t.tenantId },
            select: { publicConfig: true },
          })
        : null,
    ]);
    return mergePublicBranding(tenant?.publicConfig, loc?.publicConfig)
      .assistantDisplayName;
  }

  /** "What is your name?" / "Why are you texting me?" — answered from facts, no sales push. */
  private async handleWhoWeAre(t: Turn, act: 'name' | 'origin') {
    const name = await this.assistantName(t);
    if (act === 'name') {
      t.answers.push(
        tr(
          t.lang,
          `I’m ${name}, the dealership’s AI assistant on its website — not a person. Ask for someone anytime and I’ll show you the fastest way to reach them.`,
          `Soy ${name}, el asistente de IA de la agencia en su sitio web — no una persona. Si quiere hablar con alguien, le muestro la forma más rápida.`,
        ),
      );
      return;
    }
    // Only an actual SMS conversation would make "texting" true.
    const channel = await this.prisma.conversation
      .findFirst({
        where: { id: t.s.conversationId, tenantId: t.tenantId },
        select: { channel: true },
      })
      .catch(() => null);
    const sms = /sms|text/i.test(String(channel?.channel ?? ''));
    const never = /\b(?:never|didn'?t|did not)\b/i.test(t.message);
    t.answers.push(
      sms
        ? tr(
            t.lang,
            'You’re right to ask. This conversation is by text with the dealership. If you’d rather not get messages, reply STOP and they’ll end.',
            'Con razón pregunta. Esta conversación es por mensaje de texto con la agencia. Si prefiere no recibir mensajes, responda STOP.',
          )
        : never
          ? tr(
              t.lang,
              `You’re right — you didn’t reach out to us, and I haven’t sent you anything. I’m ${name}, the chat on the dealership’s website; I only see what’s typed in this window. No pressure at all — if you need anything, I’m here.`,
              `Tiene razón — usted no nos contactó y yo no le he enviado nada. Soy ${name}, el chat del sitio web de la agencia; solo veo lo que se escribe en esta ventana. Sin presión — si necesita algo, aquí estoy.`,
            )
          : tr(
              t.lang,
              `I’m not texting you — this is ${name}, the chat window on the dealership’s website. I haven’t sent anything to your phone or email; I only see what’s typed here.`,
              `No le estoy enviando mensajes de texto — soy ${name}, el chat del sitio web de la agencia. No he enviado nada a su teléfono ni correo; solo veo lo que se escribe aquí.`,
            ),
    );
  }

  /** "Who is your manager?" — answer from verified staff data or say plainly it isn't on file. */
  private async handlePolicyTopic(t: Turn) {
    const topic = t.u.entities.policyTopic!;
    const kc = await this.cap(t, 'knowledge');
    const knowledge = kc.allowed
      ? await this.knowledge.search({
          tenantId: t.tenantId,
          locationId: t.locationId,
          query: t.message,
          forWidget: true,
          limit: 3,
        })
      : [];
    const policy = await this.getPolicy(t);
    let features: string[] | undefined;
    let vehicleLabelText = t.st.selectedLabel;
    let advertisedPrice: number | null = null;
    if (t.st.selectedVin) {
      const v = await this.inventory.getVehicleByVin(
        t.tenantId,
        t.st.selectedVin,
      );
      if (v) {
        features = v.features;
        vehicleLabelText = vehicleLabel(v, true);
        advertisedPrice = v.price ?? null;
      }
    }
    let hoursSummary: string | null = null;
    if (topic === 'walk_in') {
      const hours = await this.getHours(t);
      if (hours?.verified)
        hoursSummary = StoreHoursService.summarize(hours, 'store', t.lang);
    }
    const fact = answerDealershipFact({
      topic,
      knowledge: knowledge.map((h) => ({ title: h.title, content: h.content })),
      docFee: policy.docFee,
      taxRatePercent: policy.taxRatePercent,
      policyConfigured: policy.mode === 'DEALER_CONFIGURED',
      features,
      vehicleLabel: vehicleLabelText,
      hoursSummary,
      advertisedPrice,
    });
    if (
      fact.source !== 'none' &&
      fact.source !== 'general_automotive_knowledge'
    )
      t.sources.add(fact.source);
    if (fact.source === 'general_automotive_knowledge')
      t.sources.add('general_automotive_knowledge');
    if (knowledge.length) t.sources.add('knowledge_base');
    t.answers.push(t.lang === 'es' ? fact.es : fact.en);
    t.facts.push((t.lang === 'es' ? fact.es : fact.en).slice(0, 300));
  }

  private async handleManagerQuestion(t: Turn) {
    const kc = await this.cap(t, 'knowledge');
    if (kc.allowed) {
      const hits = await this.knowledge.search({
        tenantId: t.tenantId,
        locationId: t.locationId,
        query: t.message,
        forWidget: true,
        limit: 3,
      });
      if (hits.length) {
        t.sources.add('knowledge_base');
        t.answers.push(
          tr(
            t.lang,
            `Here's what the dealership has on file: ${hits
              .map((h) => h.content)
              .join(' ')
              .slice(0, 500)}`,
            `Esto es lo que la agencia tiene registrado: ${hits
              .map((h) => h.content)
              .join(' ')
              .slice(0, 500)}`,
          ),
        );
        return;
      }
    }
    t.answers.push(
      tr(
        t.lang,
        'I don’t have the managers’ names in what I can verify, so I won’t guess. I can ask a manager to reach out to you, though.',
        'No tengo los nombres de los gerentes en la información que puedo verificar, así que no voy a adivinar. Sí puedo pedir que un gerente le contacte.',
      ),
    );
    this.ask(
      t,
      'confirm_handoff',
      tr(t.lang, 'Want me to do that?', '¿Quiere que lo haga?'),
      3,
    );
  }

  /** Short replies that only make sense against the previous assistant message. */
  private async handleFollowUp(t: Turn): Promise<boolean> {
    const f = t.u.entities.followUp;
    if (!f) return false;
    const offer = this.freshOffer(t) ?? t.st.lastOffer;
    switch (f) {
      case 'who_is_that':
        t.answers.push(
          offer?.kind === 'handoff' ||
            /team|manager|someone/i.test(offer?.text ?? '')
            ? tr(
                t.lang,
                'Someone on the dealership’s team — I don’t have individual names I can verify here, so I won’t guess.',
                'Alguien del equipo de la agencia — no tengo nombres que pueda verificar, así que no voy a adivinar.',
              )
            : tr(
                t.lang,
                'Sorry — who do you mean?',
                'Perdón — ¿a quién se refiere?',
              ),
        );
        return true;
      case 'hold_on':
        t.answers.push(
          tr(
            t.lang,
            'Take your time — I’ll be right here.',
            'Tómese su tiempo — aquí estoy.',
          ),
        );
        return true;
      case 'what_do_you_mean':
        t.answers.push(
          offer?.text
            ? tr(
                t.lang,
                `Sorry — let me put it simply. I was asking: ${offer.text}`,
                `Perdón — se lo digo más simple. Le preguntaba: ${offer.text}`,
              )
            : tr(
                t.lang,
                'Sorry, that wasn’t clear. What can I help you with?',
                'Perdón, no fui claro. ¿En qué le ayudo?',
              ),
        );
        return true;
      case 'why': {
        const WHY: Partial<Record<OfferKind, [string, string]>> = {
          zip: [
            'The registration ZIP decides which sales tax and registration fees apply — that’s what turns the price into an out-the-door number.',
            'El código postal de registro define qué impuestos y cargos aplican — así se calcula el precio final.',
          ],
          contact: [
            'So the team can reach you about this — I only share it with this dealership.',
            'Para que el equipo le contacte sobre esto — solo lo comparto con esta agencia.',
          ],
          date: [
            'So I can put in the visit request for a time that works for you — the team then confirms it.',
            'Para pedir la visita en un horario que le funcione — luego el equipo la confirma.',
          ],
          payment: [
            'Just so you can see a ballpark monthly number — it’s an estimate, not an offer.',
            'Solo para que vea un pago mensual aproximado — es un estimado, no una oferta.',
          ],
          credit: [
            'It’s the only way to see real financing terms — the lender sets the rate after reviewing it.',
            'Es la única forma de ver términos reales — el prestamista define la tasa al revisarla.',
          ],
        };
        const w = offer ? WHY[offer.kind] : undefined;
        t.answers.push(
          w
            ? t.lang === 'es'
              ? w[1]
              : w[0]
            : tr(
                t.lang,
                'Fair question — what part would you like me to explain?',
                'Buena pregunta — ¿qué parte quiere que le explique?',
              ),
        );
        return true;
      }
      case 'send_it':
        if (offer?.kind === 'credit') {
          await this.handleCreditApp(t);
          return true;
        }
        if (offer?.kind === 'otd') {
          await this.handleOtd(t);
          return true;
        }
        t.answers.push(
          tr(
            t.lang,
            'Happy to — what would you like me to send?',
            'Con gusto — ¿qué le envío?',
          ),
        );
        return true;
      case 'show_me':
        if (offer?.kind === 'payment') await this.handlePayment(t);
        else if (t.st.selectedVin) await this.handleResume(t);
        else await this.handleSearch(t);
        return true;
      case 'that_one':
        if (t.st.visibleVins.length === 1 || t.u.entities.vehicle) {
          await this.handleSelect(t);
        } else {
          this.ask(
            t,
            'vehicle_choice',
            tr(
              t.lang,
              'Which one — the color or trim is enough.',
              '¿Cuál — el color o la versión es suficiente.',
            ),
            2,
          );
        }
        return true;
    }
    return false;
  }

  /**
   * Weather / sports. Facts only from a live provider (with source + retrieval time). Without
   * one, say plainly we can't check live — never present memory as current.
   */
  private async handleLiveInfo(t: Turn) {
    const topic =
      t.u.entities.liveTopic ??
      (/\b(weather|rain|snow|forecast)\b/i.test(t.message)
        ? 'weather'
        : 'sports');
    if (topic === 'sports') {
      const r = await this.liveInfo.sports();
      t.live = `sports: ${r.status} (${r.reason}) — no live scores, results or schedules may be stated`;
      t.answers.push(
        tr(
          t.lang,
          'I can’t check live scores or schedules — I don’t have a live sports feed connected, so I won’t guess a result.',
          'No puedo revisar marcadores ni horarios en vivo — no tengo una fuente deportiva conectada, así que no voy a adivinar.',
        ),
      );
      return;
    }
    let place = this.liveInfo.resolvePlace(t.message);
    if (!place && t.locationId) {
      const loc = await this.prisma.location.findFirst({
        where: { id: t.locationId, tenantId: t.tenantId },
        select: { address: true, timezone: true },
      });
      place =
        this.liveInfo.resolvePlace(loc?.address) ??
        (loc?.timezone === 'America/Chicago' ? 'chicago' : null);
    }
    if (!place) {
      this.ask(
        t,
        'none',
        tr(t.lang, 'Which city should I check?', '¿De qué ciudad?'),
        3,
      );
      return;
    }
    const w = await this.liveInfo.weather(place);
    if (w.status !== 'ok') {
      t.live = 'weather: unavailable — no forecast may be stated';
      t.answers.push(
        w.status === 'unknown_place'
          ? tr(
              t.lang,
              'I can only check live weather for the Chicago area right now.',
              'Por ahora solo puedo revisar el clima en vivo del área de Chicago.',
            )
          : tr(
              t.lang,
              'I can’t reach the live weather service right now, so I won’t guess a forecast.',
              'No puedo consultar el clima en vivo ahora, así que no voy a adivinar.',
            ),
      );
      return;
    }
    t.sources.add('live_weather_nws');
    const lines = w.periods.map(
      (p) =>
        `${p.name}: ${p.temperature}°${p.unit}, ${p.shortForecast}${p.precipitationChance != null ? `, ${p.precipitationChance}% chance of precipitation` : ''}${p.wind ? `, wind ${p.wind}` : ''}`,
    );
    t.live = `weather for ${w.place} from ${w.source}, retrieved ${w.retrievedAt}:\n${lines.join('\n')}`;
    const [a, b] = w.periods;
    t.answers.push(
      tr(
        t.lang,
        `Per the National Weather Service for ${w.place}: ${a.name.toLowerCase()}, ${a.temperature}°${a.unit} and ${a.shortForecast.toLowerCase()}${b ? `; ${b.name.toLowerCase()}, ${b.temperature}°${b.unit} and ${b.shortForecast.toLowerCase()}` : ''}.`,
        `Según el Servicio Meteorológico Nacional para ${w.place}: ${a.name}, ${a.temperature}°${a.unit}, ${a.shortForecast}${b ? `; ${b.name}, ${b.temperature}°${b.unit}, ${b.shortForecast}` : ''}.`,
      ),
    );
    t.facts.push(...lines.map((l) => `NWS ${w.place} ${l}`));
  }

  /** "Let's go back to the Jeep" — restore the shopping vehicle and recap where we were. */
  private async handleResume(t: Turn) {
    const st = t.st;
    if (!st.selectedVin) return this.handleSearch(t);
    const v = await this.inventory.getVehicleByVin(t.tenantId, st.selectedVin);
    if (!v) return this.handleSearch(t);
    // A model named in the message that isn't the selected one is a new search, not a return.
    const named = t.u.entities.vehicle?.model?.toLowerCase();
    if (named && !(v.model ?? '').toLowerCase().includes(named))
      return this.handleSearch(t);
    st.selectedLabel = vehicleLabel(v, true);
    st.selectedStock = v.stock ?? undefined;
    st.selectedStatus = v.status ?? undefined;
    st.department = 'sales';
    st.visibleVins = [v.vin];
    t.vehicles = [v];
    t.type = 'vehicle_carousel';
    await this.attachVehicleEvidence(t, [v]);
    const recap: string[] = [];
    if (v.status === 'IN_TRANSIT')
      recap.push(
        tr(t.lang, 'it’s still marked in transit', 'sigue en tránsito'),
      );
    const est = st.payment.lastEstimate;
    if (est && est.vin === v.vin)
      recap.push(
        tr(
          t.lang,
          `your estimate was about ${money(est.monthly)}/mo with ${money(est.downPayment)} down over ${est.termMonths} months`,
          `su estimado era unos ${money(est.monthly)}/mes con ${money(est.downPayment)} de enganche a ${est.termMonths} meses`,
        ),
      );
    if (st.otd?.requestId && st.otd.vin === v.vin)
      recap.push(
        tr(
          t.lang,
          'your out-the-door quote request is saved',
          'su solicitud de precio final está guardada',
        ),
      );
    if (st.appointment) {
      const visitKind =
        st.appointment.type === 'SERVICE' ? 'service visit' : 'visit';
      const visitKindEs =
        st.appointment.type === 'SERVICE' ? 'visita de servicio' : 'visita';
      recap.push(
        tr(
          t.lang,
          `your ${visitKind} request for ${st.appointment.requestedDate ?? ''} is ${st.appointment.status === 'CONFIRMED' ? (st.appointment.sandbox ? 'a demo booking on the sandbox scheduler, not a real appointment' : 'confirmed') : 'still a request'}`.replace(
            '  ',
            ' ',
          ),
          `su solicitud de ${visitKindEs} del ${st.appointment.requestedDate ?? ''} está ${st.appointment.status === 'CONFIRMED' ? (st.appointment.sandbox ? 'como reserva de prueba en el sistema de demostración, no es una cita real' : 'confirmada') : 'pendiente'}`,
        ),
      );
    }
    t.answers.push(
      tr(
        t.lang,
        `Back to the ${st.selectedLabel}${recap.length ? ` — ${recap.join('; ')}` : ''}.`,
        `De vuelta al ${st.selectedLabel}${recap.length ? ` — ${recap.join('; ')}` : ''}.`,
      ),
    );
    this.ask(
      t,
      'none',
      tr(
        t.lang,
        'What would you like to do next on it?',
        '¿Qué le gustaría hacer ahora con él?',
      ),
      7,
    );
  }

  /** "Actually I changed my mind" — drop whatever was being collected, keep what's true. */
  private handleChangeOfMind(t: Turn) {
    const st = t.st;
    st.draftAppointment = undefined;
    st.pending = 'none';
    t.answers.push(
      st.selectedLabel
        ? tr(
            t.lang,
            `No problem at all. Want to look at something other than the ${st.selectedLabel}, or change something else?`,
            `No hay problema. ¿Quiere ver algo distinto al ${st.selectedLabel}, o cambiar otra cosa?`,
          )
        : tr(
            t.lang,
            'No problem at all — what would you like to do instead?',
            'No hay problema — ¿qué le gustaría hacer en su lugar?',
          ),
    );
  }

  /** The customer says we didn't answer. Own it, name the question, give the honest path. */
  private handleNotAnswered(t: Turn) {
    const st = t.st;
    const q = st.openQuestions[st.openQuestions.length - 1];
    if (q) {
      t.answers.push(
        tr(
          t.lang,
          `You’re right, sorry — I didn’t give you a straight answer on “${q.slice(0, 120)}”. That’s something I can’t verify from the dealership’s information, and I won’t make it up.`,
          `Tiene razón, perdón — no le di una respuesta clara sobre “${q.slice(0, 120)}”. Eso no lo puedo verificar con la información de la agencia, y no lo voy a inventar.`,
        ),
      );
      this.ask(
        t,
        'confirm_handoff',
        tr(
          t.lang,
          'Want me to get a person from the team on it?',
          '¿Quiere que alguien del equipo se encargue?',
        ),
        1,
      );
    } else {
      t.answers.push(
        tr(
          t.lang,
          'Tell me the question again and I’ll give you a straight answer — or tell you plainly if it’s something I can’t verify.',
          'Perdón — dígame la pregunta otra vez y le doy una respuesta directa, o le digo claramente si es algo que no puedo verificar.',
        ),
      );
    }
  }

  private handleUnknown(t: Turn) {
    if (t.answers.length || t.narration.length || t.questions.length) return;
    const st = t.st;
    // Ask ONE clarifying question grounded in where the conversation is — never a menu.
    const text =
      st.department === 'service'
        ? tr(
            t.lang,
            "Sorry, I didn't quite catch that — is this about your service visit, or something else?",
            'Perdón, no le entendí bien — ¿es sobre su servicio, o algo más?',
          )
        : st.selectedLabel
          ? tr(
              t.lang,
              `Sorry, I didn't quite follow — is that about the ${st.selectedLabel}, or something else?`,
              `Perdón, no le entendí — ¿es sobre el ${st.selectedLabel}, o algo más?`,
            )
          : this.pick(
              t,
              t.lang === 'es'
                ? ['Perdón, no le entendí bien. ¿Me cuenta un poco más?']
                : [
                    "Sorry, I didn't quite catch that — could you tell me a bit more?",
                    'I want to make sure I get this right — what are you looking for?',
                  ],
              'unk',
            );
    this.ask(t, 'none', text, 9);
  }

  // ───────────────────────────────────────── sales desk (structured cards)
  //
  // Everything below is gated on the `salesDeskCards` flag (default off) and is reached only
  // from the seven marked hook points above. Pure logic lives in ./sales-desk/*.

  private salesDeskOn(t: Turn): Promise<boolean> {
    if (!t.salesDeskFlag)
      t.salesDeskFlag = this.capabilities
        .flags(t.tenantId, t.locationId)
        .then((f) => f.salesDeskCards === true);
    return t.salesDeskFlag;
  }

  private emitStatus(
    t: Turn,
    phase: ChatStreamStatusPhase,
    en?: string,
    es?: string,
  ) {
    if (!t.onStatus) return;
    const label = en ? tr(t.lang, en, es ?? en) : undefined;
    const key = `${phase}:${label ?? ''}`;
    t.statusSent = t.statusSent ?? new Set();
    if (t.statusSent.has(key)) return;
    t.statusSent.add(key);
    try {
      t.onStatus({ phase, ...(label ? { label } : {}) });
    } catch {
      // a status listener must never break the turn
    }
  }

  /** Display name and timezone of the rooftop this conversation is bound to (server-side). */
  private async rooftop(t: Turn): Promise<{ name: string; timezone: string }> {
    if (!t.rooftopInfo) {
      const loc = t.locationId
        ? await this.prisma.location.findFirst({
            where: { id: t.locationId, tenantId: t.tenantId },
            select: { name: true, timezone: true },
          })
        : null;
      const tenant = loc
        ? null
        : await this.prisma.tenant.findUnique({
            where: { id: t.tenantId },
            select: { name: true },
          });
      t.rooftopInfo = {
        name: loc?.name ?? tenant?.name ?? '',
        timezone: loc?.timezone ?? 'America/Chicago',
      };
    }
    return t.rooftopInfo;
  }

  private contactComplete(t: Turn): boolean {
    const c = t.st.contact;
    return !!(c.firstName && (c.phone || c.email));
  }

  private activeAppointmentOfType(t: Turn, type: string): boolean {
    const a = t.st.appointment;
    return (
      !!a &&
      ['REQUESTED', 'PENDING_CONFIRMATION', 'CONFIRMED'].includes(a.status) &&
      a.type === type
    );
  }

  private async handleStructuredSubmission(
    t: Turn,
    input: {
      lead?: LeadSubmissionInput;
      appointment?: {
        pickerId: string;
        slotId?: string;
        requestedDate?: string;
        requestedWindow?: string;
      };
    },
  ) {
    // Consent, contact storage and bookings keep their fixed wording (no model rewrite).
    t.lockReply = true;
    if (input.lead) await this.submitLead(t, input.lead);
    else if (input.appointment)
      await this.selectAppointment(t, input.appointment);
    await this.syncTradeTarget(t);
    await this.syncLead(t);
  }

  /**
   * Lead-form submission. Validated server-side against the form this conversation was
   * offered; on any failure NOTHING is stored and the form is offered again. On success the
   * contact goes into the journey exactly like the conversational path (and through the same
   * `handleContact` propagation and lead sync), and one append-only consent record is written
   * per channel the customer actually ticked.
   */
  private async submitLead(t: Turn, lead: LeadSubmissionInput) {
    const st = t.st;
    const on =
      (await this.salesDeskOn(t)) &&
      (await this.cap(t, 'leadCapture')).allowed &&
      !st.incident?.withholdContact;
    const offered = on ? st.salesDesk?.leadForm : undefined;
    if (offered?.submittedAt && offered.id === lead.formId) {
      t.narration.push(
        tr(
          t.lang,
          'I already have your details from that form — the team will use those.',
          'Ya tengo sus datos de ese formulario — el equipo usará esos.',
        ),
      );
      return;
    }
    const v = validateLeadSubmission(lead, offered, t.lang, referenceNow());
    if (!v.ok) {
      this.metrics.increment(`chat.lead_form.refused.${v.reason}`);
      t.answers.push(leadRefusalText(v.reason, t.lang));
      if (on && !this.contactComplete(t))
        this.ask(
          t,
          st.contact.firstName ? 'contact_method' : 'contact_name',
          tr(
            t.lang,
            'Could you check the form and send it again?',
            '¿Puede revisar el formulario y enviarlo de nuevo?',
          ),
          1,
          'contact',
        );
      return;
    }
    // The form does not prove who owns the number: a text opt-in typed here never undoes an
    // opt-out sent from the handset itself. The tick is still recorded (what the form said), but
    // marked as not effective, and the lead is not flagged as textable.
    const smsGrant = v.grants.find((g) => g.ledgerChannel === 'SMS');
    const textLocked = smsGrant
      ? await this.consent.handsetOptOutStands(
          t.tenantId,
          'SMS',
          smsGrant.endpoint,
        )
      : false;
    if (textLocked) {
      v.contact.consentToText = false;
      this.metrics.increment('chat.lead_form.text_grant_not_effective');
    }
    // Consent first (append-only), so contact is never held without its consent record.
    for (const g of v.grants) {
      await this.consent.record({
        tenantId: t.tenantId,
        locationId: t.locationId,
        leadId: st.leadId ?? null,
        conversationExternalKey: t.s.externalKey,
        channel: g.ledgerChannel,
        endpoint: g.endpoint,
        purpose: 'CONVERSATIONAL',
        granted: true,
        wording: g.wording,
        wordingVersion: g.version,
        source: 'WIDGET',
        evidence: {
          capturedVia: 'lead_form',
          formId: offered!.id,
          formPurpose: offered!.purpose,
          formChannel: g.channel,
          preferredChannel: lead.preferredChannel,
          // The language the form was ISSUED in (the wording shown), not the client's claim.
          language: v.language,
          formIssuedAt: offered!.issuedAt,
          ...(textLocked && g.ledgerChannel === 'SMS'
            ? { notEffective: GRANT_NOT_EFFECTIVE_HANDSET_OPT_OUT }
            : {}),
        },
      });
    }
    if (textLocked) t.answers.push(textStaysOffText(v.language));
    const c = v.contact;
    // Same shape absorbEntities() produces for a typed "John Smith, 555…" turn.
    t.u.entities.contact = {
      firstName: c.firstName,
      lastName: c.lastName,
      ...(c.phone ? { phone: c.phone } : {}),
      ...(c.email ? { email: c.email } : {}),
    };
    st.contact = {
      ...st.contact,
      ...t.u.entities.contact,
      preferredContact: c.preferredContact,
      ...(c.consentToText ? { consentToText: true } : {}),
    };
    this.signal(t, 'contact_name');
    this.signal(t, 'contact_method');
    if (c.consentToText) this.signal(t, 'text_consent');
    offered!.submittedAt = referenceNow().toISOString();
    this.metrics.increment('chat.lead_form.submitted');
    void this.analytics.trackEvent(
      t.tenantId,
      t.locationId,
      'lead_form_submitted',
      {
        purpose: offered!.purpose,
        preferredChannel: lead.preferredChannel,
        grantedChannels: v.grants.map((g) => g.channel),
      },
      t.s.externalKey,
    );
    await this.handleContact(t);
  }

  /**
   * Appointment-picker choice. The picker/slot must be one this conversation was offered, for
   * this rooftop, and still on offer. A day + window goes down the existing REQUEST path; a
   * provider slot is booked through the scheduling adapter and is only ever reported as
   * confirmed from the adapter's receipt.
   */
  private async selectAppointment(
    t: Turn,
    sel: {
      pickerId: string;
      slotId?: string;
      requestedDate?: string;
      requestedWindow?: string;
    },
  ) {
    const st = t.st;
    const on = await this.salesDeskOn(t);
    const now = referenceNow();
    const { timezone } = await this.rooftop(t);
    const r = resolveSelection({
      selection: sel,
      state: on ? st.salesDesk : undefined,
      locationId: t.locationId,
      timezone,
      now,
    });
    const reoffer = (type: PickerAppointmentType, en: string, es: string) => {
      st.draftAppointment = { type, serviceNeed: st.service?.need };
      this.ask(t, 'appointment_date', tr(t.lang, en, es), 1, 'date');
    };
    if (!r.ok) {
      this.metrics.increment(`chat.appointment_picker.refused.${r.reason}`);
      // A spent card: say what is already booked instead of booking a second appointment.
      if (
        r.reason === 'already_booked' &&
        r.type &&
        (await this.answerExistingBooking(t, r.type, null))
      )
        return;
      t.answers.push(selectionRefusalText(r.reason, t.lang));
      if (on && r.type && r.reason !== 'wrong_location')
        reoffer(
          r.type,
          'Which of these works for you?',
          '¿Cuál de estas opciones le funciona?',
        );
      return;
    }
    const type = r.picker.type;
    if (r.kind === 'request') {
      // A repeated submit of the same choice is a no-op, not a reschedule to the same time.
      const a = st.appointment;
      if (
        a &&
        this.activeAppointmentOfType(t, a.type) &&
        a.requestedDate === isoDate(r.date) &&
        a.requestedTime === r.window
      ) {
        t.narration.push(
          tr(
            t.lang,
            'That request is already in — the team will confirm the time with you.',
            'Esa solicitud ya está registrada — el equipo le confirmará la hora.',
          ),
        );
        return;
      }
      t.u.entities.when = {
        date: r.date,
        partOfDay: r.window,
        phrase: `${isoDate(r.date)} ${r.window}`,
        inferred: false,
      };
      return this.handleAppointment(t, type);
    }
    const slotKey = `slot:${t.s.conversationId}:${r.picker.id}:${r.slot.id}`;
    // One active appointment per kind: a different slot never books a second one. (The same
    // slot again is an idempotent replay of the saved booking and goes through.)
    if (await this.answerExistingBooking(t, type, slotKey)) return;
    this.emitStatus(
      t,
      'checking',
      'Checking with the scheduler',
      'Consultando el sistema de citas',
    );
    t.u.entities.when = {
      date: r.date,
      time: r.time,
      phrase: 'selected slot',
      inferred: false,
    };
    t.slotBooking = {
      idempotencyKey: slotKey,
      startUtc: r.slot.startUtc,
      providerSlotId: r.slot.providerSlotId,
    };
    const mark = {
      answers: t.answers.length,
      narration: t.narration.length,
      questions: t.questions.length,
    };
    await this.handleAppointment(t, type);
    if (t.slotRejected) {
      // The scheduler did not take it: say so plainly, book nothing, offer fresh times.
      t.answers.length = mark.answers;
      t.narration.length = mark.narration;
      t.questions.length = mark.questions;
      t.answers.push(
        t.slotRejected === 'unavailable'
          ? tr(
              t.lang,
              'That time was just taken, so nothing was booked.',
              'Ese horario se acaba de ocupar, así que no se reservó nada.',
            )
          : tr(
              t.lang,
              'That time can’t be booked anymore, so nothing was booked.',
              'Ese horario ya no se puede reservar, así que no se reservó nada.',
            ),
      );
      reoffer(
        type,
        'Which other time works for you?',
        '¿Qué otro horario le funciona?',
      );
      return;
    }
    // A booking was saved: the card (and any other remembered slot card of this kind) is spent.
    if (st.appointment && this.activeAppointmentOfType(t, st.appointment.type))
      st.salesDesk = settlePickersAfterBooking(st.salesDesk, {
        pickerId: r.picker.id,
        slotId: r.slot.id,
        type,
      });
  }

  /**
   * When this conversation already has an active appointment of the same kind (and the
   * selection is not a replay of that very booking), tell the customer the truth — what exists,
   * that nothing new was booked — and offer the existing change flow. Returns true when it
   * answered. Reads the row, so a booking staff have since cancelled does not block a new one.
   */
  private async answerExistingBooking(
    t: Turn,
    type: PickerAppointmentType,
    replayKey: string | null,
  ): Promise<boolean> {
    const st = t.st;
    const cur = st.appointment;
    if (
      !cur ||
      !this.activeAppointmentOfType(t, cur.type) ||
      bookingFamily(cur.type) !== bookingFamily(type)
    )
      return false;
    const row = await this.prisma.appointment.findFirst({
      where: { id: cur.id, tenantId: t.tenantId },
      select: {
        status: true,
        type: true,
        requestedDate: true,
        requestedTime: true,
        idempotencyKey: true,
      },
    });
    if (!row) return false;
    if (
      !['REQUESTED', 'PENDING_CONFIRMATION', 'CONFIRMED'].includes(row.status)
    ) {
      st.appointment = { ...cur, status: row.status };
      return false;
    }
    if (replayKey && row.idempotencyKey === replayKey) return false;
    st.appointment = { ...cur, status: row.status };
    const what =
      row.type === 'SERVICE'
        ? tr(t.lang, 'service visit', 'cita de servicio')
        : row.type === 'TEST_DRIVE'
          ? tr(t.lang, 'test drive', 'prueba de manejo')
          : tr(t.lang, 'visit', 'visita');
    const label = this.apptLabel(t, row);
    this.metrics.increment('chat.appointment_picker.already_booked');
    t.answers.push(
      row.status === 'CONFIRMED'
        ? cur.sandbox
          ? tr(
              t.lang,
              `You already have a ${what} booked for ${label} on the sandbox scheduler (a demo booking, not a real appointment), so nothing new was booked.`,
              `Ya tiene una ${what} reservada para el ${label} en el sistema de demostración (una reserva de prueba, no una cita real), así que no se reservó nada nuevo.`,
            )
          : tr(
              t.lang,
              `You already have a ${what} booked for ${label}, so nothing new was booked.`,
              `Ya tiene una ${what} reservada para el ${label}, así que no se reservó nada nuevo.`,
            )
        : tr(
            t.lang,
            `You already have a ${what} request in for ${label}, so nothing new was booked.`,
            `Ya tiene una solicitud de ${what} para el ${label}, así que no se reservó nada nuevo.`,
          ),
    );
    st.draftAppointment = undefined;
    this.ask(
      t,
      'appointment_date',
      tr(
        t.lang,
        'Do you want to change it? If so, which day works better?',
        '¿Quiere cambiarla? Si es así, ¿qué día le funciona mejor?',
      ),
      1,
      'date',
    );
    return true;
  }

  /**
   * True (and the contact question is asked) when an authorised scheduler would offer real
   * slots but we do not yet know who is booking. Without a scheduler the engine's own order
   * stands: request first, contact afterwards.
   */
  private async salesDeskNeedsContactFirst(
    t: Turn,
    type: 'SALES' | 'TEST_DRIVE' | 'SERVICE',
  ): Promise<boolean> {
    const st = t.st;
    if (
      t.slotBooking ||
      t.u.entities.when?.date ||
      this.contactComplete(t) ||
      st.incident?.withholdContact ||
      this.activeAppointmentOfType(t, type)
    )
      return false;
    if (!(await this.salesDeskOn(t))) return false;
    if (!(await this.cap(t, 'leadCapture')).allowed) return false;
    const offer = await this.appointments.offerableSlots({
      tenantId: t.tenantId,
      locationId: t.locationId,
      type,
      now: referenceNow(),
    });
    if (!offer?.slots.length) return false;
    st.draftAppointment = {
      type,
      serviceNeed: st.service?.need,
      when: t.u.entities.when,
      resumeAfterContact: true,
    };
    this.serviceSchedulingAsk(
      t,
      st.contact.firstName ? 'contact_method' : 'contact_name',
      st.contact.firstName
        ? tr(
            t.lang,
            "What's the best number or email to confirm with you?",
            '¿Cuál es el mejor número o correo para confirmarle?',
          )
        : tr(
            t.lang,
            'Happy to set that up. Who should the team ask for?',
            'Con gusto. ¿A nombre de quién lo dejo?',
          ),
      2,
      'contact',
    );
    return true;
  }

  private async resumeDraftAfterContact(t: Turn) {
    const d = t.st.draftAppointment;
    if (
      !d?.resumeAfterContact ||
      !this.contactComplete(t) ||
      t.handled.has('DRAFT_RESUMED') ||
      t.handled.has('SALES_APPOINTMENT') ||
      t.handled.has('SERVICE_APPOINTMENT')
    )
      return;
    if (d.type !== 'SALES' && d.type !== 'TEST_DRIVE' && d.type !== 'SERVICE')
      return;
    if (!(await this.salesDeskOn(t))) return;
    t.handled.add('DRAFT_RESUMED');
    await this.handleAppointment(t, d.type);
  }

  private async appointmentCardExtras(
    t: Turn,
    a: Appointment,
    res: Extract<AppointmentRequestResult, { status: 'saved' }>,
  ) {
    // Provider fields come from the adapter receipt and only with a confirmation.
    const p = res.outcome === 'confirmed' ? res.provider : undefined;
    // A sandbox booking is labelled even when the structured cards are off.
    if (!(await this.salesDeskOn(t)))
      return p?.sandbox ? { sandbox: true } : {};
    const r = await this.rooftop(t);
    return {
      rooftopName: r.name,
      department: departmentLabel(
        a.type === 'SERVICE'
          ? 'service'
          : a.type === 'PARTS'
            ? 'parts'
            : 'sales',
        t.lang,
      ),
      timezone: a.timezone ?? r.timezone,
      ...(p
        ? {
            providerRef: p.ref,
            providerName: p.name,
            startsAt: p.startsAt,
            ...(p.sandbox ? { sandbox: true } : {}),
          }
        : {}),
    };
  }

  private async attachSalesDeskCards(t: Turn, q: Question | undefined) {
    if (!(await this.salesDeskOn(t))) return;
    if (t.vehicles?.length) t.vehicles = await this.enrichVehicles(t);
    if (!q) return;
    if (
      q.key === 'contact_name' ||
      q.key === 'contact_last_name' ||
      q.key === 'contact_method'
    )
      await this.attachLeadForm(t);
    else if (q.key === 'appointment_date' || q.key === 'appointment_time')
      await this.attachPicker(t);
  }

  /**
   * A vehicle chosen by a card button arrives as a VIN only. Cards that name the vehicle load
   * its label here (this tenant's inventory only) so the form and picker say which vehicle,
   * not nothing. Never invents a label: an unknown VIN stays unlabelled.
   */
  private async ensureSelectedLabel(t: Turn) {
    const st = t.st;
    if (!st.selectedVin || st.selectedLabel) return;
    const v = await this.inventory.getVehicleByVin(t.tenantId, st.selectedVin);
    if (v) st.selectedLabel = vehicleLabel(v, true);
  }

  private async attachLeadForm(t: Turn) {
    const st = t.st;
    await this.ensureSelectedLabel(t);
    if (st.incident?.withholdContact || this.contactComplete(t)) return;
    if (!(await this.cap(t, 'leadCapture')).allowed) return;
    // TEXT is offered only when SMS is really enabled for this tenant/location.
    const channels = leadFormChannels((await this.cap(t, 'sms')).allowed);
    const apptType = st.appointment?.type ?? st.draftAppointment?.type;
    const purpose: LeadFormPurpose =
      apptType === 'TEST_DRIVE'
        ? 'test_drive'
        : apptType === 'SERVICE'
          ? 'service'
          : apptType
            ? 'sales'
            : st.parts?.inquiryId
              ? 'parts'
              : st.handoff?.escalationId
                ? 'callback'
                : 'sales';
    const prev = st.salesDesk?.leadForm;
    const { card, offered } = buildLeadForm({
      purpose,
      rooftopName: (await this.rooftop(t)).name,
      vehicleLabel:
        purpose === 'sales' || purpose === 'test_drive'
          ? (st.selectedLabel ?? null)
          : null,
      vin:
        purpose === 'sales' || purpose === 'test_drive'
          ? (st.selectedVin ?? null)
          : null,
      channels,
      lang: t.lang,
      now: referenceNow(),
      // A form still waiting for an answer keeps its id, so the one on screen stays valid.
      reuse:
        prev &&
        !prev.submittedAt &&
        prev.purpose === purpose &&
        prev.channels.join() === channels.join()
          ? prev
          : undefined,
    });
    st.salesDesk = { ...st.salesDesk, leadForm: offered };
    t.cards.push(card);
  }

  private async attachPicker(t: Turn) {
    const st = t.st;
    await this.ensureSelectedLabel(t);
    if (!(await this.cap(t, 'appointments')).allowed) return;
    const active = st.appointment
      ? this.activeAppointmentOfType(t, st.appointment.type)
      : false;
    const raw =
      st.draftAppointment?.type ?? (active ? st.appointment!.type : null);
    if (raw !== 'SALES' && raw !== 'TEST_DRIVE' && raw !== 'SERVICE') return;
    const type: PickerAppointmentType = raw;
    if (type === 'SERVICE' && !(await this.cap(t, 'service')).allowed) return;
    const now = referenceNow();
    const rooftop = await this.rooftop(t);
    const hours = await this.getHours(t);
    const department = departmentFor(type);
    const startFrom = st.draftAppointment?.when?.date ?? null;
    const days = requestOnlyDays({
      now,
      timezone: rooftop.timezone,
      hours,
      department,
      startFrom,
    });
    // Real slots only from an authorised scheduler, only for a known customer, and never
    // while an existing request of this type is being moved (that stays a request).
    let provider: Parameters<typeof buildPicker>[0]['provider'];
    if (!this.activeAppointmentOfType(t, type) && this.contactComplete(t)) {
      const offer = await this.appointments.offerableSlots({
        tenantId: t.tenantId,
        locationId: t.locationId,
        type,
        now,
      });
      if (offer) {
        let slots = usableProviderSlots({
          slots: offer.slots,
          now,
          timezone: rooftop.timezone,
          hours,
          department,
          max: 48,
        });
        if (startFrom) {
          const sameDay = slots.filter(
            (s) =>
              s.startUtc &&
              this.localIso(s.startUtc, rooftop.timezone) ===
                isoDate(startFrom),
          );
          if (sameDay.length) slots = sameDay;
        }
        slots = slots.slice(0, 12);
        if (slots.length)
          provider = {
            connectionId: offer.connectionId,
            provider: offer.provider,
            sandbox: offer.sandbox,
            slots,
          };
      }
    }
    if (!provider && !days.length) return;
    const { card, offered } = buildPicker({
      type,
      lang: t.lang,
      rooftopName: rooftop.name,
      timezone: rooftop.timezone,
      locationId: t.locationId,
      vehicleLabel: st.selectedLabel ?? null,
      vin: st.selectedVin ?? null,
      serviceNeed: st.service?.need ?? null,
      now,
      days,
      provider,
    });
    st.salesDesk = rememberPicker(st.salesDesk, offered);
    t.cards.push(card);
  }

  private localIso(utc: string, timeZone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(utc));
  }

  /** Additive vehicle fields: owning rooftop, verified listing URL, fee inclusion. */
  private async enrichVehicles(t: Turn): Promise<InventoryVehicle[]> {
    const list = t.vehicles ?? [];
    const locationIds = [
      ...new Set(list.map((v) => v.locationId).filter((x): x is string => !!x)),
    ];
    const locations = locationIds.length
      ? await this.prisma.location.findMany({
          where: { tenantId: t.tenantId, id: { in: locationIds } },
          select: { id: true, name: true, publicConfig: true },
        })
      : [];
    const rows = await this.prisma.vehicle.findMany({
      where: { tenantId: t.tenantId, vin: { in: list.map((v) => v.vin) } },
      select: { vin: true, rawSource: true },
    });
    const policy = await this.getPolicy(t).catch(() => null);
    const byId = new Map(locations.map((l) => [l.id, l]));
    const raw = new Map(rows.map((r) => [r.vin, r.rawSource]));
    return list.map((v) => {
      const loc = v.locationId ? byId.get(v.locationId) : undefined;
      const site =
        loc?.publicConfig && typeof loc.publicConfig === 'object'
          ? (loc.publicConfig as Record<string, unknown>).websiteUrl
          : null;
      return {
        ...v,
        vdpUrl: v.simulated
          ? null
          : verifiedVdpUrl(
              raw.get(v.vin),
              typeof site === 'string' ? site : null,
            ),
        rooftopName: loc?.name ?? null,
        // The pricing policy is the conversation rooftop's; it says nothing about others.
        priceIncludesDealerFees:
          v.locationId && v.locationId === t.locationId
            ? priceIncludesDealerFees(policy)
            : null,
      };
    });
  }

  // ───────────────────────────────────────── lead sync

  /** Point the trade at the vehicle being bought, never at the trade itself. */
  private async syncTradeTarget(t: Turn) {
    const tr0 = t.st.trade;
    if (!tr0?.requestId || !t.st.selectedVin) return;
    const tradeModel = (tr0.model ?? '').toLowerCase();
    const selected = (t.st.selectedLabel ?? '').toLowerCase();
    if (tradeModel && selected.includes(tradeModel)) return;
    await this.prisma.tradeRequest.updateMany({
      where: { id: tr0.requestId, tenantId: t.tenantId },
      data: { desiredVehicleVin: t.st.selectedVin },
    });
  }

  /** What makes this request "the same request" across conversations (docs/LEAD_DEDUPE.md). */
  private leadDedupeInput(t: Turn): { facts: DedupeFacts; summary: string } {
    const st = t.st;
    const department: DedupeFacts['department'] =
      st.department === 'service'
        ? 'SERVICE'
        : st.department === 'parts'
          ? 'PARTS'
          : 'SALES';
    const has = (s: string) => (st.signals as string[]).includes(s);
    const intent =
      department === 'SERVICE'
        ? 'service'
        : department === 'PARTS'
          ? 'parts'
          : has('test_drive_requested')
            ? 'test_drive'
            : has('appointment_requested')
              ? 'appointment'
              : has('hold_requested')
                ? 'hold'
                : has('purchase_ready')
                  ? 'purchase'
                  : has('trade_provided')
                    ? 'trade'
                    : has('finance_interest')
                      ? 'finance'
                      : has('handoff_requested') ||
                          st.specialist?.reason === 'callback'
                        ? 'callback'
                        : 'general';
    const vehicleKey = vehicleKeyOf({
      vin: st.selectedVin ?? st.pageVehicle?.vin,
      stock: st.selectedVin ? undefined : st.pageVehicle?.stock,
      model: st.pageVehicle?.model ?? st.criteria.model,
      year: st.pageVehicle?.year ?? st.criteria.year,
    });
    const a =
      st.appointment && st.appointment.status !== 'CANCELLED'
        ? st.appointment
        : null;
    // An explicit, specific ask (a day/time) is material new information.
    const requestKey =
      a && (a.requestedDate || a.requestedTime)
        ? `appointment:${a.type}:${a.requestedDate ?? ''}T${a.requestedTime ?? ''}`
        : null;
    const vehicle = st.selectedLabel ?? vehicleKey ?? 'no vehicle';
    return {
      facts: { department, intent, vehicleKey, requestKey },
      // No contact details: department, intent and the vehicle label only.
      summary: `${department} · ${intent} · ${vehicle}`.slice(0, 300),
    };
  }

  private async syncLead(t: Turn) {
    const st = t.st;
    const hasContact = !!(
      st.contact.firstName &&
      (st.contact.phone || st.contact.email)
    );
    const actionable = st.signals.some((s) =>
      [
        'appointment_requested',
        'test_drive_requested',
        'trade_provided',
        'finance_interest',
        'handoff_requested',
        'service_request',
        'parts_request',
        'hold_requested',
        'purchase_ready',
      ].includes(s),
    );
    if (
      !hasContact &&
      !(actionable && (st.contact.phone || st.contact.email || st.leadId))
    )
      return;
    if (!(await this.cap(t, 'leadCapture')).allowed) return;
    // A specialist request goes to the store complete: wait one turn for the last name we
    // asked for (asked once; a shopper who skips it is not asked again).
    const sp = st.specialist && !st.specialist.promised ? st.specialist : null;
    if (
      sp &&
      hasContact &&
      !st.contact.lastName &&
      (sp.lastNameAskedTurn === undefined ||
        sp.lastNameAskedTurn === st.turnCount)
    )
      return;
    const score = scoreJourney(st.signals, {
      hasAppointment: !!st.appointment && st.appointment.status !== 'CANCELLED',
      hasContact,
      hasVehicle: !!st.selectedVin,
      handoffOpen: !!st.handoff?.escalationId,
    });
    const lead = await this.leads.upsertJourneyLead({
      tenantId: t.tenantId,
      locationId: t.locationId,
      conversationId: t.s.conversationId,
      firstName: st.contact.firstName,
      lastName: st.contact.lastName,
      phone: st.contact.phone,
      email: st.contact.email,
      zipCode: st.otd?.zip,
      interestedVin: st.selectedVin ?? st.pageVehicle?.vin,
      interestedStock: st.selectedVin ? undefined : st.pageVehicle?.stock,
      budget: st.criteria.maxPrice,
      desiredPayment: st.payment.maxMonthly,
      financingNeeded:
        st.signals.includes('finance_interest') ||
        st.signals.includes('credit_link_offered')
          ? true
          : undefined,
      leaseVsPurchase: st.payment.leaseOrPurchase,
      tradeInInterest: st.trade?.requestId ? true : undefined,
      purchaseTimeline: st.timeline,
      languagePreference: st.language,
      preferredContact:
        st.contact.preferredContact ??
        (st.contact.phone ? 'phone' : st.contact.email ? 'email' : undefined),
      consentToText: st.contact.consentToText,
      utmSource: st.attribution?.utmSource,
      utmMedium: st.attribution?.utmMedium,
      utmCampaign: st.attribution?.utmCampaign,
      // ── group-routing hook 5/5: a sales lead that came through the group site says so.
      source: leadSourceFor(
        st.groupOrigin,
        st.department === 'service'
          ? 'widget_service'
          : st.department === 'parts'
            ? 'widget_parts'
            : st.specialist?.reason === 'callback'
              ? 'widget_callback'
              : 'widget',
      ),
      score: score.score,
      stage: score.stage,
      scoreReasons: score.reasons,
      scoreVersion: score.version,
      nextBestAction: score.nextBestAction,
      dedupe: this.leadDedupeInput(t),
    });
    // Cross-conversation duplicate (docs/LEAD_DEDUPE.md): the store was already handed this
    // request by an earlier conversation, so nothing new is created or sent — no lead, no
    // delivery, no CRM job, no follow-up campaign. The customer-facing reply is EXACTLY what
    // a newly queued lead gets (the same code below, same wording): a different sentence
    // would tell anyone who types a phone number and e-mail whether that person already has
    // a request at this store. The suppression detail is staff-only (Command Center).
    const suppressed =
      lead.dedupe?.outcome === 'suppressed' ? lead.dedupe : null;
    if (suppressed) {
      if (!st.duplicateOf) {
        this.metrics.increment('chat.lead_dedupe.suppressed');
        void this.analytics.trackEvent(
          t.tenantId,
          t.locationId,
          'lead_duplicate_suppressed',
          { reason: suppressed.reason },
          t.s.externalKey,
        );
      }
      st.duplicateOf = {
        leadId: suppressed.matchedLeadId,
        engagementId: suppressed.engagementId,
      };
    } else st.duplicateOf = undefined;
    const isNewLead = !suppressed && !st.leadId;
    if (!suppressed) st.leadId = lead.id;
    // Consent captured before the lead existed (lead form, text consent) is linked to it now.
    // Nothing of this conversation is attached to another conversation's lead.
    if (!suppressed)
      await this.consent
        .linkLead(t.tenantId, t.s.externalKey, lead.id)
        .catch(() => undefined);
    if (st.appointment?.id && !suppressed) {
      await this.prisma.appointment.updateMany({
        where: { id: st.appointment.id, tenantId: t.tenantId, leadId: null },
        data: { leadId: lead.id },
      });
    }
    if (isNewLead) {
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        'lead_captured',
        { stage: score.stage },
        t.s.externalKey,
      );
      // Test traffic never enrols a customer follow-up.
      if (!turnIsSynthetic())
        await this.campaigns.onEvent({
          tenantId: t.tenantId,
          locationId: t.locationId,
          trigger: 'lead.no_response',
          subjectId: lead.id,
        });
    }
    // CRM writeback is capability-gated and durable (outbox) — never a fake sync.
    // A suppressed duplicate sends nothing. It is suppressed only while the matched lead's
    // own delivery is in motion, so "queued" below is true of the customer's request.
    const routed = suppressed
      ? { queued: true, routes: [] as string[] }
      : await this.crmSync.onLeadChanged(
          t.tenantId,
          t.locationId,
          lead.id,
          isNewLead ? 'lead.created' : 'lead.updated',
        );
    // The lead exists and leadCapture is allowed (in production: a verified, live route).
    if (sp && hasContact) {
      sp.promised = true;
      const store = await this.prisma.tenant
        .findUnique({
          where: { id: t.tenantId },
          select: { name: true, slug: true },
        })
        .catch(() => null);
      // "On its way" only when a delivery to this store was really queued; a saved lead with
      // no route is called saved, with the store's own verified number. Neither wording says
      // the store has received it, confirmed it or been notified.
      const queued = routed?.queued === true;
      const dept =
        st.department === 'service' || st.department === 'parts'
          ? st.department
          : 'sales';
      const phone = queued
        ? null
        : ((store?.slug
            ? dealerDirectoryFor(store.slug)?.self?.phones[dept]
            : null) ?? (await this.locationPhone(t).catch(() => null)));
      t.narration.push(
        leadHandoffLine(t.lang === 'es' ? 'es' : 'en', {
          firstName: st.contact.firstName ?? '',
          storeName: store?.name ?? null,
          via: st.contact.phone ? 'phone' : 'email',
          queued,
          phone: phone || null,
        }),
      );
      t.lockReply = true;
      void this.analytics.trackEvent(
        t.tenantId,
        t.locationId,
        'specialist_lead_created',
        {
          reason: sp.reason,
          zip: !!st.otd?.zip,
          vehicle: !!(st.selectedVin ?? st.pageVehicle),
        },
        t.s.externalKey,
      );
    }
  }

  // ───────────────────────────────────────── finish

  private journeySummary(t: Turn): JourneySummary {
    const st = t.st;
    const est = st.payment.lastEstimate;
    const paymentCurrent =
      !!est && (!st.selectedVin || est.vin === st.selectedVin);
    return {
      selectedVehicle: st.selectedVin
        ? { vin: st.selectedVin, label: st.selectedLabel ?? st.selectedVin }
        : null,
      payment:
        paymentCurrent && est
          ? {
              vin: est.vin,
              monthly: est.monthly,
              termMonths: est.termMonths,
              downPayment: est.downPayment,
              aprSource: est.aprSource,
              product: 'finance',
              status: 'estimate',
              includesTaxAndFees: est.includesTaxAndFees,
            }
          : null,
      trade: st.trade?.requestId
        ? {
            summary: [st.trade.year, st.trade.make, st.trade.model]
              .filter(Boolean)
              .join(' '),
            requestId: st.trade.requestId,
          }
        : null,
      appointment: st.appointment
        ? {
            id: st.appointment.id,
            label: this.apptLabel(t, {
              requestedDate: st.appointment.requestedDate ?? null,
              requestedTime: st.appointment.requestedTime ?? null,
              type: st.appointment.type,
            }),
            status: st.appointment.status,
            ...(st.appointment.sandbox ? { sandbox: true } : {}),
          }
        : null,
      // OFFERED = live link shown; PREVIEW = labeled demo preview (never reaches the vendor).
      // Neither means sent, clicked, submitted or approved.
      creditApplication: st.finance?.creditLinkOffered
        ? { state: st.finance.creditPreview ? 'PREVIEW' : 'OFFERED' }
        : null,
      otdQuote:
        st.otd?.requestId &&
        (!st.selectedVin || !st.otd.vin || st.otd.vin === st.selectedVin)
          ? {
              status: st.otd.estimated ? 'ESTIMATE_SHOWN' : 'REQUESTED',
              vin: st.otd.vin,
              total:
                (
                  t.cards.find((c) => c.kind === 'otd_quote') as
                    | { total: number | null }
                    | undefined
                )?.total ?? null,
            }
          : null,
      service:
        st.service?.need || st.service?.vehicle
          ? {
              need: st.service?.need,
              vehicle: st.service?.vehicle
                ? [
                    st.service.vehicle.year,
                    st.service.vehicle.make,
                    st.service.vehicle.model,
                  ]
                    .filter(Boolean)
                    .join(' ')
                : undefined,
            }
          : null,
      parts: st.parts?.inquiryId
        ? { need: st.parts.need, status: 'REQUESTED' }
        : null,
      handoff: st.handoff?.escalationId
        ? {
            state: st.handoff.notified
              ? 'notified'
              : st.handoff.queued
                ? 'queued'
                : 'recorded',
          }
        : null,
    };
  }

  /** Information still needed to act on something the customer already asked for. */
  private outstandingQuestion(t: Turn): Question | undefined {
    const st = t.st;
    // An out-the-door request gathers its own inputs first (vehicle, ZIP, payment method);
    // contact details come after, so an answer like "60614" is never read as a name.
    const otdGathering =
      st.specialist?.reason === 'otd' &&
      ((!!st.otd?.requestId && !st.otd?.zip) ||
        st.pending === 'payment_method' ||
        st.pending === 'figure_meaning' ||
        (st.pending === 'vehicle_choice' && !st.selectedVin));
    const needsContact =
      !st.incident?.withholdContact &&
      ((st.appointment &&
        ['REQUESTED', 'PENDING_CONFIRMATION'].includes(
          st.appointment.status,
        )) ||
        !!st.handoff?.escalationId ||
        (!!st.specialist && !st.specialist.promised && !otdGathering));
    const sp =
      st.specialist && !st.specialist.promised && !otdGathering
        ? st.specialist
        : null;
    if (sp && !st.contact.firstName)
      return {
        key: 'contact_name',
        text:
          sp.reason === 'otd'
            ? tr(
                t.lang,
                'So a specialist can put that number together for you, may I have your first and last name?',
                'Para que un especialista le prepare ese número, ¿me da su nombre y apellido?',
              )
            : tr(
                t.lang,
                'Happy to have a specialist reach out. May I have your first and last name?',
                'Con gusto le contacta un especialista. ¿Me da su nombre y apellido?',
              ),
        priority: 10,
      };
    if (
      sp &&
      st.contact.firstName &&
      !st.contact.lastName &&
      sp.lastNameAskedTurn === undefined
    ) {
      sp.lastNameAskedTurn = st.turnCount;
      return {
        key: 'contact_last_name',
        text: tr(
          t.lang,
          `Thanks, ${st.contact.firstName}. And your last name?`,
          `Gracias, ${st.contact.firstName}. ¿Y su apellido?`,
        ),
        priority: 10,
      };
    }
    if (sp && !st.contact.phone && !st.contact.email)
      return {
        key: 'contact_method',
        text: tr(
          t.lang,
          "What's the best phone number or email for the specialist to reach you?",
          '¿Cuál es el mejor teléfono o correo para que el especialista le contacte?',
        ),
        priority: 10,
      };
    // After a topic change, say WHY we still need it instead of a bare "who should they ask for?".
    const offTopic =
      !!st.appointment &&
      !t.u.intents.some((i) => /APPOINTMENT|PROVIDE_CONTACT/.test(i.intent));
    const forWhat = offTopic
      ? st.appointment!.type === 'SERVICE'
        ? tr(
            t.lang,
            'For your service request, ',
            'Para su solicitud de servicio, ',
          )
        : tr(
            t.lang,
            'For your visit request, ',
            'Para su solicitud de visita, ',
          )
      : '';
    if (needsContact && !st.contact.firstName) {
      return {
        key: 'contact_name',
        text: forWhat
          ? `${forWhat}${tr(t.lang, 'who should the team ask for?', '¿a nombre de quién lo dejo?')}`
          : tr(
              t.lang,
              'Who should the team ask for?',
              '¿A nombre de quién lo dejo?',
            ),
        priority: 10,
      };
    }
    if (needsContact && !st.contact.phone && !st.contact.email) {
      return {
        key: 'contact_method',
        text: tr(
          t.lang,
          "What's the best number or email to confirm with you?",
          '¿Cuál es el mejor número o correo para confirmarle?',
        ),
        priority: 10,
      };
    }
    if (
      st.pending === 'parts_vin' &&
      st.parts?.inquiryId &&
      !st.parts.vin &&
      !t.handled.has('PARTS_INQUIRY')
    ) {
      return {
        key: 'parts_vin',
        text: tr(
          t.lang,
          'Whenever you have it, the VIN lets the parts team confirm the right part.',
          'Cuando lo tenga, el VIN permite confirmar la pieza correcta.',
        ),
        priority: 10,
      };
    }
    return undefined;
  }

  private staffHandlingResponse(s: TurnSession): ChatResponse {
    return {
      reply: '',
      segments: [],
      type: 'staff_handling',
      cards: [],
      quickReplies: [],
      journey: {},
      provenance: { sources: [], verifiedFactsOnly: true },
      evidence: [],
      conversation: {
        language: s.state.language ?? 'en',
        handoffState: s.handoffState,
        aiPaused: true,
        pending: 'none',
      },
      delivery: { urgent: true, toolCount: 0, minTypingMs: 0, maxTypingMs: 0 },
    };
  }

  private async finish(
    t: Turn,
    opts: { forcedReply?: string; started: number },
  ): Promise<ChatResponse> {
    const st = t.st;
    // Exactly one follow-up question: highest priority wins; it defines `pending`.
    const ranked = [...t.questions].sort((a, b) => a.priority - b.priority);
    // Don't nag: an informational question the customer just skipped isn't repeated verbatim
    // on the very next turn (unless it's required to complete what they asked right now).
    const skipped = (k: PendingQuestion) =>
      k !== 'none' &&
      st.lastAsked?.key === k &&
      st.lastAsked.turn === st.turnCount &&
      !t.u.intents.some((i) => i.intent === 'PROVIDE_CONTACT');
    let q: Question | undefined = ranked.find(
      (x) => x.priority <= 2 || !skipped(x.key),
    );
    let silentPending: PendingQuestion | undefined;
    // A question we just asked and are deliberately not repeating is still the one an answer
    // ("60614", "Saturday") belongs to.
    const quiet = ranked.find((x) => x.key !== 'none' && skipped(x.key));
    if (quiet) silentPending = quiet.key;
    if (!q && !opts.forcedReply) {
      const o = this.outstandingQuestion(t);
      if (o && !skipped(o.key)) q = o;
      else if (o) silentPending = o.key; // still awaiting it — just don't nag
    }
    // Natural pacing: do not mechanically ask a soft discovery question after every answer.
    // Critical questions (priority ≤ 2) and empty turns still get a follow-up.
    if (
      q &&
      shouldSuppressRankedFollowUp({
        customerMessage: t.message,
        hasSubstantiveAnswers: t.answers.length > 0,
        questionPriority: q.priority,
        questionKey: q.key,
        forcedReply: Boolean(opts.forcedReply),
      })
    ) {
      silentPending = silentPending ?? (q.key !== 'none' ? q.key : undefined);
      q = undefined;
    }
    // Never answer with nothing: if the only thing left to say is the question we asked last
    // turn, ask it again (an empty "How can I help?" is worse than a repeat).
    if (
      !q &&
      !opts.forcedReply &&
      !t.answers.length &&
      !t.narration.length &&
      quiet
    )
      q = quiet;
    if (q && q.key !== 'none')
      st.lastAsked = { key: q.key, turn: st.turnCount + 1 };
    st.lastOffer = q
      ? {
          kind: offerFor(q),
          text: q.text,
          vin: st.selectedVin,
          department: st.department ?? null,
          turn: st.turnCount + 1,
        }
      : undefined;
    st.pending = q?.key ?? silentPending ?? 'none';
    const flags = await this.capabilities.flags(t.tenantId, t.locationId);
    const verboseReplies = flags.verboseReplies === true;
    const rapportEnabled = flags.contextualRapport === true;

    // Optional daypart opener (never invents weather/sports; task turns skipped).
    let rapportPrefix: string | undefined;
    if (rapportEnabled && !opts.forcedReply && !t.socialPrefix) {
      const rapport = decideRapport({
        config: {
          ...DEFAULT_RAPPORT_CONFIG,
          ...parseRapportConfig({ enabled: true }),
          enabled: true,
        },
        customerMessage: t.message,
        isTaskTurn:
          t.answers.length > 0 ||
          t.cards.length > 0 ||
          t.u.intents.some((i) =>
            /INVENTORY|VEHICLE|PAYMENT|APPOINTMENT|TRADE|SERVICE|PARTS|PRICE|FINANCE|CREDIT/.test(
              i.intent,
            ),
          ),
        priorRapportCount: st.rapportCount ?? 0,
        verifiedWeather: t.live?.includes('weather') ? t.live : undefined,
        verifiedSports: t.live?.includes('sports') ? t.live : undefined,
        lang: t.lang,
      });
      if (rapport.inject && rapport.opener) {
        rapportPrefix = rapport.opener;
        st.rapportCount = (st.rapportCount ?? 0) + 1;
      }
    }

    const ack =
      t.answers.length > 0
        ? undefined
        : chooseAcknowledgement({
            sentiment: t.u.sentiment,
            intents: t.u.intents.map((i) => i.intent),
            isCorrection: t.isCorrection,
            lang: t.lang,
            recentOpeners: st.recentOpeners,
          });
    const preserveAll =
      !!opts.forcedReply ||
      !!t.lockReply ||
      t.u.intents.some((i) => i.intent === 'SAFETY_URGENT') ||
      t.narration.some((n) => /couldn't save that|no pude guardar/.test(n));
    const planned = planConciseResponse(
      {
        acknowledgement: opts.forcedReply
          ? undefined
          : (t.socialPrefix ?? rapportPrefix ?? ack),
        directAnswer: opts.forcedReply ? [opts.forcedReply] : t.answers,
        actionNarration: opts.forcedReply ? [] : t.narration,
        followUpQuestion: opts.forcedReply ? undefined : q?.text,
      },
      {
        customerMessage: t.message,
        verboseRepliesFlag: verboseReplies,
        intents: t.u.intents.map((i) => i.intent),
        hasCards: t.cards.length > 0,
        preserveAll,
        channel: t.s.channel === 'SMS' ? 'SMS' : 'WIDGET',
        aiPaused: t.s.aiPaused,
        handoffOpen:
          t.s.handoffState === 'ASSIGNED' ||
          t.s.handoffState === 'JOINED' ||
          t.s.handoffState === 'REQUESTED',
      },
    );
    const plan = compose(planned.plan);
    const verbosityMode: VerbosityMode = planned.verbosityMode;
    let draft =
      plan.text || tr(t.lang, 'How can I help?', '¿En qué le puedo ayudar?');
    if (!verboseReplies && !preserveAll) {
      // Deterministic path: keep complete sentences within the concise budget.
      const budgeted = chooseReplyWithinBudget({
        draft,
        mode: verbosityMode,
      });
      draft = budgeted.text;
    }
    if (signature(draft) === st.lastReplySig && !q) {
      // Same question asked again: keep the facts, but don't answer like a recording.
      draft = `${draft} ${tr(t.lang, 'Is there anything else I can help you with?', '¿Hay algo más en lo que le pueda ayudar?')}`;
    } else if (signature(draft) === st.lastReplySig && q) {
      // Re-asking the same thing: never drop the question itself. Say why we're asking again.
      const said = (planned.plan.directAnswer ?? [])
        .concat(planned.plan.actionNarration ?? [])
        .join(' ')
        .trim();
      if (isServiceSchedulingPending(q.key)) {
        draft = said
          ? `${said} ${q.text}`
          : `${tr(t.lang, 'Sorry, I still need one detail —', 'Perdón, aún me falta un dato —')} ${q.text.charAt(0).toLowerCase()}${q.text.slice(1)}`;
      } else {
        draft = said
          ? `${said} ${tr(t.lang, 'Or is there something else I can help with?', '¿O hay algo más en lo que le pueda ayudar?')}`
          : `${tr(t.lang, 'Sorry, I still need one detail —', 'Perdón, aún me falta un dato —')} ${q.text.charAt(0).toLowerCase()}${q.text.slice(1)}`;
      }
    }

    // Language layer: polish with LLM (router → fallback). Claims present in the server
    // draft were produced from tool evidence; anything NEW the model adds is stripped.
    let reply = draft;
    let segments = plan.segments.length ? plan.segments : [draft];
    const llmOff = !!flags.llmDisabled;
    // Handoff/urgent turns are composed too (the validator keeps the honest delivery status);
    // only turns where a tool failed keep the fixed error wording.
    const usePolish =
      !llmOff &&
      !opts.forcedReply &&
      !t.lockReply &&
      !t.u.intents.some((i) => i.intent === 'SAFETY_URGENT') &&
      !t.narration.some((n) => /couldn't save that|no pude guardar/.test(n)) &&
      draft.length > 0;
    // Claude composes the reply from the conversation, memory and tool results; the
    // validator keeps it grounded. A model-answered knowledge reply is already model-written.
    if (
      usePolish &&
      t.languageModel !== 'answered' &&
      this.composer.isEnabled()
    ) {
      const transcript = (
        await this.store
          .recentMessages(t.s.conversationId, 10)
          .catch(
            () =>
              [] as Array<{ role: string; content: string; createdAt: Date }>,
          )
      )
        .filter((m) => m.role === 'USER' || m.role === 'ASSISTANT')
        .map((m) => ({
          role: m.role as 'USER' | 'ASSISTANT',
          content: m.content,
        }));
      // the current message is passed separately
      if (
        transcript.length &&
        transcript[transcript.length - 1].role === 'USER'
      )
        transcript.pop();
      const deptMap: Record<string, PlaybookDepartment> = {
        sales: PlaybookDepartment.SALES,
        service: PlaybookDepartment.SERVICE,
        parts: PlaybookDepartment.PARTS,
        finance: PlaybookDepartment.FINANCE,
      };
      const hints = await this.playbooks
        .publishedHints(
          t.tenantId,
          t.locationId,
          st.department ? deptMap[st.department] : PlaybookDepartment.GENERAL,
        )
        .catch(() => null);
      // Which store this chat belongs to is verified configuration, not something a handler
      // has to have looked up: the composer may always state it. Phone numbers stay out —
      // the egress redactor would mask them.
      const ident = await this.openConversation
        .storeIdentity(t.tenantId, t.locationId, '')
        .catch(() => null);
      if (ident?.storeName)
        t.facts.push(
          `STORE IDENTITY (verified): this chat is for ${ident.storeName}${ident.address ? `, ${ident.address}` : ''}${ident.groupName ? `; part of ${ident.groupName}` : ''}${ident.siblings.length ? `; other stores in the group, each a separate business: ${ident.siblings.map((x) => (x.address ? `${x.name} (${x.address})` : x.name)).join('; ')}` : ''}`,
        );
      this.emitStatus(t, 'composing');
      const res = await this.composer.compose({
        message: t.message,
        teamReachable: t.teamReachable,
        transcript,
        memory: this.memorySummary(t),
        draft,
        facts: [
          ...t.facts,
          ...verifiedFactsFrom(t.evidence).map(
            (f) => `${f.claimType}: ${JSON.stringify(f).slice(0, 300)}`,
          ),
        ],
        cards: this.cardSummaries(t),
        live: t.live,
        language: t.lang,
        assistantName: await this.assistantName(t),
        tenantId: t.tenantId,
        styleHints: hints
          ? {
              tone: hints.tone,
              brevity: verboseReplies ? 'detailed' : hints.brevity,
              oneQuestion: hints.oneQuestion,
              approvedPhrases: hints.approvedPhrases,
              forbiddenPhrases: hints.forbiddenPhrases,
              playbookKey: hints.key,
              playbookVersion: hints.version,
            }
          : verboseReplies
            ? { brevity: 'detailed' }
            : undefined,
      });
      if (res.status === 'composed' || res.status === 'repaired') {
        const composed = stripFiller(res.text);
        const picked = chooseReplyWithinBudget({
          composed,
          draft,
          mode: verbosityMode,
        });
        reply = picked.text;
        segments = [reply];
        t.languageModel = res.status;
        if (picked.source === 'draft') {
          this.metrics.increment('chat.compose.budget_fallback');
          t.fallbackReason = [
            t.fallbackReason,
            'length_budget',
            CONVERSATION_POLICY_VERSION,
          ]
            .filter(Boolean)
            .join(',');
        } else {
          this.metrics.increment('chat.compose.budget_ok');
        }
      } else if (res.status === 'fallback' && res.reasons[0] !== 'no_model') {
        t.languageModel = 'discarded';
        t.fallbackReason = res.reasons.join(',');
      }
    }
    // Final concise guard on deterministic / fallback path
    if (!verboseReplies && !preserveAll) {
      const finalPick = chooseReplyWithinBudget({
        composed: reply,
        draft,
        mode: verbosityMode,
      });
      reply = finalPick.text;
      segments = [reply];
      if (planned.length.warnings.length) {
        this.metrics.increment('chat.policy.length_warning');
      }
    }
    const hasAppointmentCard = t.cards.some((c) => c.kind === 'appointment');
    if (q && !hasAppointmentCard) {
      reply = ensureServiceSchedulingFollowUp({
        reply,
        followUpText: q.text,
        pendingKey: q.key,
      });
      segments = [reply];
    }
    // Simulated inventory is never presented unlabeled, whatever the model did with the draft.
    if (
      t.simulatedThisTurn &&
      !/\b(?:demo|demonstration|simulated|sample data)\b|simulad|demostraci(?:o|ó)n/i.test(
        reply,
      )
    ) {
      reply = `${reply} ${tr(t.lang, '(Simulated demo inventory, not live stock.)', '(Inventario simulado de demostración, no existencias reales.)')}`;
      segments = [reply];
    }
    // Listed vAuto units (no availability field from the vendor) are never called in stock or
    // available, whichever lane wrote the text; the store confirms availability.
    {
      const listed = this.applyListedWording(t, reply);
      if (listed !== reply) {
        reply = listed;
        segments = [reply];
      }
    }
    // The tools write English or Spanish. A customer writing in another script gets the same
    // reply in their language; numbers and status words must survive or the original is sent.
    if (
      !opts.forcedReply &&
      !llmOff &&
      // safety wording and locked replies are never rewritten, in any language
      !t.lockReply &&
      !t.urgent &&
      /\p{Script=Arabic}|\p{Script=Devanagari}|\p{Script=Cyrillic}|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Thai}|\p{Script=Hebrew}/u.test(
        t.message,
      )
    ) {
      const translated = await this.openConversation
        .translateReply({
          reply,
          customerMessage: t.message,
          tenantId: t.tenantId,
        })
        .catch(() => null);
      if (translated) {
        reply = translated;
        segments = [reply];
      }
    }
    if (ack) st.recentOpeners = [...st.recentOpeners, ack].slice(-4);
    st.lastReplySig = signature(reply);
    // A question that lives inside the reply text ("Want to adjust the down payment or term?")
    // is still what a following "yes" answers.
    if (!st.lastOffer || st.lastOffer.kind === 'other') {
      const asked = reply
        .split(/(?<=[.!?])\s+/)
        .reverse()
        .find((x) => /\?\s*$/.test(x));
      if (asked) {
        const inferred = offerFor({ key: 'none', text: asked, priority: 9 });
        // A model-written "want someone to reach out?" is not an offer we can keep with no receiver.
        const kind =
          inferred === 'handoff' && !t.teamReachable ? 'other' : inferred;
        if (kind !== 'other' || !st.lastOffer)
          st.lastOffer = {
            kind,
            text: asked,
            vin: st.selectedVin,
            department: st.department ?? null,
            turn: st.turnCount + 1,
          };
      }
    }
    st.turnCount += 1;

    // ── sales-desk hook 7/7: structured cards for the question being asked, and the
    // additive vehicle fields. A no-op (byte-identical response) when the flag is off.
    if (!opts.forcedReply) await this.attachSalesDeskCards(t, q);

    // Mid-turn ownership: if staff claimed the thread while we were composing, do not send AI.
    const owned = await this.prisma.conversation
      .findFirst({
        where: { id: t.s.conversationId, tenantId: t.tenantId },
        select: { aiPaused: true, handoffState: true },
      })
      .catch(() => null);
    if (
      owned?.aiPaused ||
      owned?.handoffState === 'ASSIGNED' ||
      owned?.handoffState === 'JOINED'
    ) {
      this.metrics.increment('chat.ai_cancelled_human_owns');
      await this.store.save(t.s);
      return this.staffHandlingResponse(t.s);
    }

    const handoffState = t.conversationExtra.handoffState;
    await this.store.save(t.s, handoffState ? { handoffState } : {});
    const evidence = publicEvidence(t.evidence);
    const sources = [...t.sources];
    const inventoryAsOf = t.evidence
      .filter((e) => e.field === 'inventory_availability' && e.sourceUpdatedAt)
      .map((e) => e.sourceUpdatedAt!)
      .sort()
      .pop();
    const disclaimers = [
      ...new Set(
        t.evidence.filter((e) => e.disclaimer).map((e) => e.disclaimer!),
      ),
    ];
    const provenance: ChatProvenance = {
      sources,
      inventoryAsOf: inventoryAsOf ?? null,
      verifiedFactsOnly: t.evidence.every((e) => e.verified || !!e.disclaimer),
      disclaimer: disclaimers.slice(0, 2).join(' ') || undefined,
      languageModel: t.languageModel,
      modelInterpreted: t.modelInterpreted,
      fallbackReason: t.fallbackReason,
    };
    await this.store.appendMessage(t.s, 'ASSISTANT', reply, {
      type: t.type ?? 'reply',
      intents: t.u.intents.map((i) => i.intent),
      cards: t.cards.map((c) => ({
        kind: c.kind,
        ...('id' in c ? { id: c.id } : {}),
      })),
      vins: t.vehicles?.map((v) => v.vin),
      evidence: evidence.map((e) => ({
        field: e.field,
        verified: e.verified,
        source: e.source,
      })),
      language: t.lang,
    });
    this.metrics.increment('chat.latency_ms_total', Date.now() - opts.started);
    const hint = deliveryHint({
      textLength: reply.length,
      toolCount: t.toolCount,
      urgent: t.urgent,
      isError: !!opts.forcedReply,
    });
    return {
      reply,
      segments,
      type: t.type,
      vehicles: t.vehicles,
      ...(t.type === 'payment_summary' && t.legacyPayment
        ? t.legacyPayment
        : {}),
      cards: t.cards,
      quickReplies: t.quickReplies,
      journey: this.journeySummary(t),
      provenance,
      evidence,
      conversation: {
        language: t.lang,
        handoffState: handoffState ?? t.s.handoffState,
        aiPaused: false,
        pending: st.pending ?? 'none',
      },
      delivery: { urgent: t.urgent, toolCount: t.toolCount, ...hint },
    };
  }
}
