import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GET } from "../src/app/api/cases/[id]/sap-match/route";
import { GET as previewDraft } from "../src/app/api/cases/[id]/sap-match/draft/route";
import { matchFixture, postedFixture } from "./sap-posted-fixture";

const userId = "a1111111-1111-4111-8111-111111111111";
const caseId = "f8753e44-f8ac-412a-b507-58b7e79836f3";
const posting = {
  kind: "AP",
  status: "posted",
  sap_env: "test",
  sap_docnum: "848",
  error: null,
  created_at: "2026-10-01",
  updated_at: "2026-10-01",
};
const jwt =
  [
    { alg: "HS256", typ: "JWT" },
    {
      sub: userId,
      exp: Math.floor(Date.now() / 1000) + 3600,
      aud: "authenticated",
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".dGVzdA";

function setup(
  t: TestContext,
  options: {
    postings?: (typeof posting)[];
    ownsCase?: boolean;
    validSession?: boolean;
    environment?: string;
    createdAt?: string;
    origin?: string;
    deleted?: boolean;
    draftJob?: Record<string, unknown> | null;
    nextCases?: string[];
    postedCases?: string[];
    historyError?: boolean;
    jobs?: Record<string, unknown>[];
  } = {},
) {
  const env = {
    SUPABASE_INTERNAL_URL: "https://db.example.invalid",
    SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    SAP_API_ENV: options.environment ?? "test",
    SAP_LIVE_CASES_FROM:
      options.environment === "live" ? "2026-09-30T00:00:00Z" : "",
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      assert.equal(
        url.origin,
        env.SUPABASE_INTERNAL_URL,
        "Tests must not contact real services",
      );
      calls.push(url.pathname);
      assert.equal(
        init?.method ?? "GET",
        "GET",
        "Reading status must not write anything",
      );
      if (url.pathname === "/auth/v1/user") {
        return options.validSession === false
          ? Response.json({ message: "Invalid token" }, { status: 401 })
          : Response.json({
              id: userId,
              aud: "authenticated",
              role: "authenticated",
            });
      }
      assert.equal(url.searchParams.get("owner_user_id"), `eq.${userId}`);
      if (url.pathname === "/rest/v1/packet_cases") {
        if (url.searchParams.get("select") === "id") {
          assert.equal(url.searchParams.get("id"), `neq.${caseId}`);
          assert.equal(url.searchParams.get("deleted_at"), "is.null");
          assert.equal(
            url.searchParams.get("status"),
            "in.(completed,accepted,rejected)",
          );
          return Response.json((options.nextCases ?? []).map((id) => ({ id })));
        }
        assert.equal(url.searchParams.get("id"), `eq.${caseId}`);
        if ("draftJob" in options) {
          const select = url.searchParams.get("select") ?? "";
          assert.match(select, /sap_match_jobs\(status,/);
          assert.equal(
            url.searchParams.get("sap_match_jobs.owner_user_id"),
            `eq.${userId}`,
          );
          if (select.includes("packet_documents(")) {
            assert.equal(
              url.searchParams.get("packet_documents.order"),
              "created_at.asc",
            );
            assert.ok(
              url.searchParams
                .get("packet_mismatches.field_name")
                ?.startsWith("eq."),
            );
          } else {
            assert.match(select, /plan:result->result->payload/);
            assert.doesNotMatch(
              select,
              /sap_match_jobs\(status,result\)|context/,
            );
          }
          return Response.json(
            options.ownsCase === false
              ? []
              : [
                  {
                    created_at: "2026-10-01T00:00:00Z",
                    sapOriginCreatedAt: options.origin,
                    deleted_at: options.deleted ? "2026-10-04" : null,
                    sap_match_jobs: options.draftJob,
                    packet_mismatches: [],
                    packet_documents: [],
                  },
                ],
          );
        }
        assert.equal(
          url.searchParams.get("sap_postings.owner_user_id"),
          `eq.${userId}`,
        );
        assert.equal(
          url.searchParams.get("sap_postings.order"),
          "created_at.asc",
        );
        const select = url.searchParams.get("select") ?? "";
        assert.match(select, /sap_postings\(kind,status,sap_env/);
        assert.match(
          select,
          /sapOriginCreatedAt:processing_meta->sapOriginCreatedAt/,
        );
        assert.doesNotMatch(select, /sap_match_jobs|\*/);
        return Response.json(
          options.ownsCase === false
            ? []
            : [
                {
                  id: caseId,
                  status: "accepted",
                  sap_postings: options.postings ?? [posting],
                  sapOriginCreatedAt: options.origin,
                  deleted_at: null,
                  created_at: options.createdAt ?? "2026-10-01T00:00:00Z",
                },
              ],
        );
      }
      if (
        url.pathname === "/rest/v1/sap_postings" &&
        url.searchParams.get("select") === "case_id"
      ) {
        assert.equal(
          url.searchParams.get("sap_env"),
          `eq.${options.environment ?? "test"}`,
        );
        assert.equal(url.searchParams.get("kind"), "eq.AP");
        assert.equal(url.searchParams.get("status"), "eq.posted");
        return Response.json(
          (options.postedCases ?? []).map((id) => ({ case_id: id })),
        );
      }
      assert.equal(url.searchParams.get("case_id"), `eq.${caseId}`);
      if (url.pathname === "/rest/v1/case_review_events") {
        if (options.historyError)
          return Response.json(
            { message: "History unavailable" },
            { status: 403 },
          );
        return Response.json([
          {
            action: "sap_ap_invoice_posted",
            created_at: "2026-10-01T12:00:00Z",
          },
        ]);
      }
      if (url.pathname === "/rest/v1/sap_match_jobs") {
        if (options.jobs) return Response.json(options.jobs);
        return Response.json([
          {
            status: "running",
            stage: "Reading SAP documents",
            error: null,
            attempt_count: 1,
            requested_at: "2026-10-04",
            finished_at: null,
            result: null,
          },
        ]);
      }
      throw new Error(`Unexpected API call: ${url.pathname}`);
    },
  );
  return calls;
}

async function read(refresh = false, preview = false) {
  return GET(
    new Request(
      `https://app.example.invalid/api/cases/${caseId}/sap-match?${new URLSearchParams({ ...(refresh ? { refresh: "1" } : {}), ...(preview ? { preview: "1" } : {}) })}`,
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    ),
    { params: Promise.resolve({ id: caseId }) },
  );
}

for (const refresh of [false, true]) {
  test(`posted invoice returns immediately without reading or enqueueing a match (refresh=${refresh})`, async (t) => {
    const calls = setup(t);
    const result = await read(refresh);
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.postable, false);
    assert.equal(body.reason, "Posted as A/P invoice 848");
    assert.equal(body.matchJob, undefined);
    assert.equal(body.postings[0].sap_docnum, "848");
    assert.deepEqual(calls, [
      "/auth/v1/user",
      "/rest/v1/packet_cases",
      "/rest/v1/case_review_events",
      "/rest/v1/packet_cases",
    ]);
  });
}

test("posted invoice in the live company also returns without starting test matching", async (t) => {
  const calls = setup(t, {
    environment: "live",
    postings: [{ ...posting, sap_env: "live" }],
  });
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).reason, "Posted as A/P invoice 848");
  assert.equal(calls.length, 4);
});

test("an old Test case cannot enqueue a Production match", async (t) => {
  const calls = setup(t, {
    environment: "live",
    createdAt: "2026-09-29",
    postings: [],
  });
  const result = await read(true);
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.sapEnv, "test");
  assert.equal(body.postable, false);
  assert.match(body.reason, /SAP Test.*read-only/);
  assert.equal(calls.at(-1), "/rest/v1/packet_cases");
});

for (const [name, postings] of [
  ["unposted case", []],
  ["posted receipt", [{ ...posting, kind: "GRN" }]],
  ["invoice in another SAP company", [{ ...posting, sap_env: "live" }]],
] as const) {
  test(`${name} still reads its SAP matching job`, async (t) => {
    const calls = setup(t, { postings: [...postings] });
    const result = await read();
    assert.equal(result.status, 200);
    assert.equal((await result.json()).matchJob.status, "running");
    assert.equal(calls.at(-1), "/rest/v1/sap_match_jobs");
  });
}

for (const refresh of [false, true]) {
  test(`prepared draft uses its saved comparison without a new match job (refresh=${refresh})`, async (t) => {
    const calls = setup(t, {
      postings: [{ ...postedFixture, status: "prepared" }],
    });
    const result = await read(refresh);
    assert.equal(result.status, 200);
    const body = await result.json();
    assert.equal(body.postable, false);
    assert.equal(body.draftDetails.match.result.status, "ready");
    assert.equal(
      body.draftDetails.match.result.lines[0].candidates[0].allocated,
      2,
    );
    assert.equal(body.matchJob, undefined);
    assert.equal(body.postings[0].payload, undefined);
    assert.deepEqual(calls, ["/auth/v1/user", "/rest/v1/packet_cases"]);
  });
}

test("legacy draft does not substitute a current GRPO search for missing historical evidence", async (t) => {
  const calls = setup(t, { postings: [{ ...posting, status: "prepared" }] });
  const result = await read(true);
  const body = await result.json();
  assert.equal(body.draftDetails.match, null);
  assert.equal(body.matchJob, undefined);
  assert.equal(calls.includes("/rest/v1/sap_match_jobs"), false);
});

test("the posted shortcut still checks case ownership", async (t) => {
  const calls = setup(t, { ownsCase: false });
  const result = await read();
  assert.equal(result.status, 404);
  assert.deepEqual(calls, ["/auth/v1/user", "/rest/v1/packet_cases"]);
});

test("the posted shortcut still requires a valid session", async (t) => {
  const calls = setup(t, { validSession: false });
  const result = await read();
  assert.equal(result.status, 401);
  assert.deepEqual(calls, ["/auth/v1/user"]);
});

test("posted details return the saved match, never the current matching job, and hide raw posting data", async (t) => {
  const calls = setup(t, {
    postings: [postedFixture],
    nextCases: ["already-posted", "next-invoice"],
    postedCases: ["already-posted"],
  });
  const result = await read(true);
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.postedDetails.match.result.status, "ready");
  assert.equal(body.postedDetails.bases[0].number, "718");
  assert.equal(body.postedDetails.nextCaseId, "next-invoice");
  assert.equal(body.postings[0].payload, undefined);
  assert.equal(body.postings[0].response, undefined);
  assert.equal(calls.includes("/rest/v1/sap_match_jobs"), false);
});

test("a history read error cannot hide a confirmed posting", async (t) => {
  setup(t, { historyError: true });
  t.mock.method(console, "error", () => {});
  const result = await read();
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.reason, "Posted as A/P invoice 848");
  assert.deepEqual(body.postedDetails.history, []);
});

test("next invoice is omitted when every other reviewable case is already posted", async (t) => {
  setup(t, { nextCases: ["completed-case"], postedCases: ["completed-case"] });
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal((await result.json()).postedDetails.nextCaseId, null);
});

for (const jobs of [
  [],
  [{ status: "succeeded", result: { sapEnv: "live", available: true } }],
]) {
  test(`Quick view won't enqueue or return a ${jobs.length ? "different company's" : "missing"} match`, async (t) => {
    const calls = setup(t, { postings: [], jobs });
    const response = await read(false, true);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.available, false);
    assert.match(data.reason, /No saved match/);
    assert.equal(calls.at(-1), "/rest/v1/sap_match_jobs");
    assert.equal(calls.length, 3);
  });
}
test("Quick view returns the comparison without its private context, even with refresh requested", async (t) => {
  const calls = setup(t, {
    postings: [],
    jobs: [
      {
        status: "succeeded",
        result: {
          sapEnv: "test",
          available: true,
          ...matchFixture,
          context: { internal: true },
        },
      },
    ],
  });
  const data = await (await read(true, true)).json();
  assert.equal(data.available, true);
  assert.equal(data.context, undefined);
  assert.equal(data.result.payload.bookedTaxable, 200);
  assert.equal(calls.length, 3);
});
test("Quick view uses the original saved draft without reading a new match", async (t) => {
  const calls = setup(t, {
    postings: [{ ...postedFixture, status: "prepared" }],
  });
  const data = await (await read(false, true)).json();
  assert.equal(data.draftDetails.match.result.payload.bookedTaxable, 200);
  assert.equal(calls.at(-1), "/rest/v1/packet_cases");
});

test("history keeps a cloned case's original environment when reading its posting", async (t) => {
  setup(t, { environment: "live", origin: "2026-09-29" });
  const body = await (await read()).json();
  assert.equal(body.sapEnv, "test");
  assert.equal(body.reason, "Posted as A/P invoice 848");
});

for (const query of [
  "",
  "seriesPreview=1",
  "seriesOptions=1&fresh=1",
  "shipFrom=1",
]) {
  for (const [label, options, status] of [
    ["unknown owner", { ownsCase: false }, 404],
    ["deleted case", { deleted: true }, 404],
    ["original test case", { environment: "live", origin: "2026-09-29" }, 409],
    ["missing job", {}, 409],
    [
      "wrong company",
      {
        draftJob: {
          status: "succeeded",
          available: true,
          sapEnv: "live",
          plan: {},
          result: { ...matchFixture, available: true, sapEnv: "live" },
        },
      },
      409,
    ],
    [
      "job in progress",
      {
        draftJob: {
          status: "running",
          available: true,
          plan: {},
          result: { ...matchFixture, available: true },
        },
      },
      409,
    ],
  ] as const) {
    test(`draft preview ${query || "header"} refuses ${label} in one scoped read`, async (t) => {
      const calls = setup(t, { draftJob: null, ...options });
      const response = await previewDraft(
        new Request(
          `https://app.example.invalid/api/cases/${caseId}/sap-match/draft?${query}`,
          { headers: { authorization: `Bearer ${jwt}` } },
        ),
        { params: Promise.resolve({ id: caseId }) },
      );
      assert.equal(response.status, status);
      assert.deepEqual(calls, ["/auth/v1/user", "/rest/v1/packet_cases"]);
    });
  }
}
