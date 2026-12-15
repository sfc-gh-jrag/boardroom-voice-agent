import type { Config } from "./config.js";
import { errorText } from "./errors.js";
import type { DomainId } from "./domains.js";
import { liveInstructions } from "./persona.js";

export type CreatedLiveSession = {
  /** openai-gpt-live-1 session id, `live_` prefix included. */
  sessionId: string;
  /** The provider's SDP answer. The browser applies it and connects directly. */
  answerSdp: string;
};

export class LiveSessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "LiveSessionError";
  }
}

/** Session create normally takes 1–3 s; past this the gateway is stuck. */
export const SESSION_CREATE_TIMEOUT_MS = 20_000;

export function liveSessionsUrl(config: Config): string {
  return `${config.snowflakeUrl}/api/v2/aigateways/${encodeURIComponent(config.aiGatewayName)}/v1/live/sessions`;
}

/** The request body for POST .../v1/live/sessions. `brief`: today's precomputed briefing, if any. */
export function liveSessionBody(config: Config, offerSdp: string, brief?: string, domain: DomainId = "provider"): Record<string, unknown> {
  return {
    session: {
      model: config.liveModel,
      instructions: liveInstructions(brief, domain),
      // Fixed for the session once created; omitting it falls back to a default voice.
      audio: { output: { voice: config.voice } },
      // This application is the backend: openai-gpt-live-1 hands data questions to the
      // browser as session.delegation.created events.
      delegation: { type: "client" },
    },
    // The provider rejects an SDP whose last line has no terminator.
    transport: { type: "webrtc", sdp: offerSdp.endsWith("\r\n") ? offerSdp : `${offerSdp}\r\n` },
  };
}

const CHECKS =
  "Check: (1) the model is listed for the account (SHOW MODELS / CORTEX_BASE_MODELS_REFRESH), " +
  "(2) cross-region inference is allowed (CORTEX_ENABLED_CROSS_REGION) if the model is served in another region, " +
  '(3) the role has the model role (GRANT DATABASE ROLE SNOWFLAKE."CORTEX-MODEL-ROLE-OPENAI-GPT-LIVE-1") and USAGE on the gateway, ' +
  "(4) the account is entitled to the model (Private Preview).";

/** Plain-language next step for a failed session create. Exported for tests. */
export function hint(status: number, gatewayName: string, body = "", model = "openai-gpt-live-1"): string {
  if (/not available for this account|not enabled for (this|your) account/i.test(body)) {
    return ` ${model} is not enabled for this account. This is an account entitlement: ask your Snowflake account team to enable it.`;
  }
  switch (status) {
    case 401:
      // An empty-body 401 is also what the gateway returns when the account may
      // not use the model, so a valid token is not enough to rule this out.
      return ` The token was refused, or this account may not use ${model} yet. ${CHECKS}`;
    case 403:
      return ` The role may not use AI Gateway "${gatewayName}" or ${model}. ${CHECKS}`;
    case 404:
      return ` No ${model} route on AI Gateway "${gatewayName}". Check AI_GATEWAY_NAME. ${CHECKS}`;
    case 400:
      return " The gateway rejected the request; this is often transient, so try again.";
    default:
      return status >= 500 ? " The gateway had a temporary problem; try again." : "";
  }
}

/**
 * Create an openai-gpt-live-1 call through the account's AI Gateway.
 *
 * This is the only provider call the server makes. Audio and the event data
 * channel then run directly between the browser and the model provider; the
 * server never carries media.
 */
export async function createLiveSession(
  config: Config,
  offerSdp: string,
  authHeaders: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
  brief?: string,
  domain: DomainId = "provider",
): Promise<CreatedLiveSession> {
  const url = liveSessionsUrl(config);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(liveSessionBody(config, offerSdp, brief, domain)),
      // A gateway that never answers must not leave the page on "Connecting…".
      signal: AbortSignal.timeout(SESSION_CREATE_TIMEOUT_MS),
    });
  } catch (error) {
    // fetch's own message is a bare "fetch failed"; say what was being reached.
    throw new LiveSessionError(`openai-gpt-live-1 session create: no response from ${new URL(url).host} (${errorText(error)}).`, 502, {
      cause: error,
    });
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    // The timeout also covers the body: a gateway can send headers, then stall.
    throw new LiveSessionError(`openai-gpt-live-1 session create: the response from ${new URL(url).host} broke off (${errorText(error)}).`, 502, {
      cause: error,
    });
  }

  if (!response.ok) {
    const requestId = response.headers.get("x-snowflake-request-id");
    throw new LiveSessionError(
      `openai-gpt-live-1 session create failed (${response.status}).` +
        hint(response.status, config.aiGatewayName, text, config.liveModel) +
        (requestId ? ` Request id ${requestId}.` : "") +
        (text ? ` Body: ${text.slice(0, 300)}` : " Empty body."),
      response.status,
    );
  }

  let parsed: { session?: { id?: string }; transport?: { sdp?: string } };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LiveSessionError(`openai-gpt-live-1 returned a non-JSON body: ${text.slice(0, 200)}`, 502);
  }
  const sessionId = parsed.session?.id;
  const answerSdp = parsed.transport?.sdp;
  if (!sessionId || !answerSdp) {
    throw new LiveSessionError("openai-gpt-live-1 response had no session.id or transport.sdp.", 502);
  }
  return { sessionId, answerSdp };
}
