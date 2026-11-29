import {
  createInMemoryRecommendationCandidateEventStore,
  createInMemoryRecommendationProfileSignalReplacementStore,
  createRecommendationDerivedStateInvalidationOrchestrator,
  createRecommendationEngineOrchestrator,
  createRecommendationMastodonCollectionClient,
  createRecommendationOnboardingLifecycle,
  createRecommendationPublicJsonCuratedAccountSetTransport,
  type RecommendationCuratedAccountSetTransport,
  type RecommendationDerivedStateInvalidationRequest
} from "../src/index.js";

export const SUBJECT = "user-123";
export const BASE = "https://social.example";
export const SET_ID = "c1";
export const T_PREV = "2026-09-26T06:00:00.000Z";
export const T_FRESH = "2026-09-26T06:10:00.000Z";
export const NOW = "2026-09-26T06:12:00.000Z";

export const AUTHORIZATION = {
  status: "authorized" as const,
  subjectId: SUBJECT,
  checkedAt: T_PREV,
  sourceVisibility: "public" as const,
  accessBasis: "public_web" as const
};

export interface FakeMember { name: string; state: "accepted" | "pending" | "rejected" | "revoked" }
export interface FakeSetShape {
  members: readonly FakeMember[];
  discoverable?: boolean;
  sensitive?: boolean;
  /** Left out of the body, so the read says its member list is not complete. */
  omitAccounts?: boolean;
}

/** A Mastodon collection response. Names, description and curator are here so privacy tests can look for them. */
export function collectionBody(shape: FakeSetShape): unknown {
  return {
    collection: {
      id: SET_ID,
      account_id: "owner-1",
      url: "https://example.test/collections/c1",
      name: "Secret Club Name",
      description: "Private-ish description text",
      discoverable: shape.discoverable ?? true,
      sensitive: shape.sensitive ?? false,
      tag: [{ name: "hiddenhashtag" }],
      items: shape.members.map((member) => ({ account_id: `id-${member.name}`, state: member.state }))
    },
    ...(shape.omitAccounts === true ? {} : {
      accounts: [
        { id: "owner-1", url: "https://example.test/@curatorhandle", acct: "curatorhandle" },
        ...shape.members.map((member) => ({ id: `id-${member.name}`, url: `https://example.test/users/${member.name}`, acct: `${member.name}handle` }))
      ]
    })
  };
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export interface FetchCall { url: string; init: RequestInit }
export type Responder = (url: string) => Response | Error | Promise<Response>;

/** A fetch that never touches the network. `respond` can be swapped between reads. */
export function fakeFetch(initial: Responder) {
  const state = { respond: initial, calls: [] as FetchCall[] };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    state.calls.push({ url: String(input), init: init ?? {} });
    const result = await state.respond(String(input));
    if (result instanceof Error) throw result;
    return result;
  }) as typeof fetch;
  return { fetchImpl, state };
}

export function originTransport(fetchImpl: typeof fetch, clock: { at: string }, extra: { timeoutMs?: number } = {}) {
  return createRecommendationPublicJsonCuratedAccountSetTransport({
    fetchOptions: { fetchImpl, attempts: 1, sleep: async () => undefined, random: () => 0, ...extra },
    now: () => new Date(clock.at)
  });
}

export function collectionClient(transport: RecommendationCuratedAccountSetTransport) {
  return createRecommendationMastodonCollectionClient({ baseUrl: BASE, collectionId: SET_ID, transport });
}

/** A fake origin: one set whose shape can change between reads, and a clock the test moves. */
export function fakeOrigin(initial: FakeSetShape) {
  const clock = { at: T_PREV };
  const fake = fakeFetch(() => jsonResponse(collectionBody(initial)));
  const transport = originTransport(fake.fetchImpl, clock);
  const client = collectionClient(transport);
  return {
    clock, fake, transport, client,
    serve(shape: FakeSetShape) { fake.state.respond = () => jsonResponse(collectionBody(shape)); },
    status(code: number) { fake.state.respond = () => new Response("gone", { status: code }); },
    read: () => client.readFresh({ subjectId: SUBJECT, authorization: AUTHORIZATION })
  };
}

export function lifecycleWith(evidenceVerifier: unknown, options: { store?: boolean; now?: string } = {}) {
  const engine = createRecommendationEngineOrchestrator({ profileStore: createInMemoryRecommendationProfileSignalReplacementStore(), allowEmptySubjectInitialization: true, now: () => NOW });
  const calls: RecommendationDerivedStateInvalidationRequest[] = [];
  const invalidator = { async invalidate(request: RecommendationDerivedStateInvalidationRequest) { calls.push(request); } };
  const derived = createRecommendationDerivedStateInvalidationOrchestrator({ engine, now: () => NOW, invalidators: { embeddings: invalidator, candidate_cache: invalidator, explanation_cache: invalidator } });
  const lifecycle = createRecommendationOnboardingLifecycle({
    derived, engine, now: () => options.now ?? NOW,
    ...(options.store === true ? { candidateEvents: { store: createInMemoryRecommendationCandidateEventStore(), retry: { retrySleeper: async () => undefined } } } : {}),
    ...(evidenceVerifier === undefined ? {} : { evidenceVerifier: evidenceVerifier as never })
  });
  return { lifecycle, calls };
}
