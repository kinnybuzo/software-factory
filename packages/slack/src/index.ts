// @agentrail/slack: the Slack app over Socket Mode (P2-26). See the README.
export {
  type ApprovalLookup,
  type ApprovalOutcomeLookup,
  createSlackApp,
  type SlackApp,
  type SlackAppOptions,
  type SlackApprovalVote,
  type SlackIntake,
  slackIdentity,
  submitSlackVote,
  threadEvent,
} from "./app.ts";
export {
  APPROVE_ACTION_ID,
  type ApprovalStatus,
  approvalCard,
  type Card,
  type CardMode,
  type CardValue,
  cardMode,
  decidedCard,
  decodeCardValue,
  encodeCardValue,
  escapeMrkdwn,
  runUrl,
} from "./cards.ts";
export { type Clock, systemClock } from "./clock.ts";
export {
  generateLinkCode,
  LINK_CODE_TTL_MS,
  type LinkCodes,
  linkCodeDigest,
  memoryLinkCodes,
  normalizeLinkCode,
  type SlackLinkLabels,
} from "./link.ts";
export {
  type AckDecision,
  createSocketModeClient,
  type Envelope,
  type SocketModeClient,
  type SocketModeEvent,
  type SocketModeOptions,
  socketUrlAllowed,
  type WebSocketLike,
} from "./socket.ts";
export {
  type MessageRef,
  PERMANENT_AUTH_ERRORS,
  type SlackApiResult,
  type SlackWebApi,
  type SlackWebApiOptions,
  slackWebApi,
} from "./web-api.ts";
