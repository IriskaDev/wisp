/**
 * 第二层的对外类型：实体看到的世界与情境。
 *
 * 这些类型里**不出现地址与身份实值**。实体要知道的是「有哪些地方可去、
 * 用户在哪、我在哪、能不能去」；具体怎么连、用什么身份进去，
 * 那是存档与第一层的事。
 *
 * 为什么用 `offerId` 而不用地址：地址属于实体私有存储，不该让模型抄一遍；
 * 而且短标识随回合作废，能阻止拿旧回合的标识去加错世界。
 */

export type {
  PlayBlockedReason,
  PlayCurrentView,
  PlayOffer,
  PlaySaveBrief,
  PlaySituation,
} from '@wisp/play-api';

/** 加入请求的结果（受理阶段）。 */
export type PlayJoinAcceptResult =
  | { readonly ok: true; readonly offerId: string; readonly state: 'joining' }
  | { readonly ok: false; readonly reason: string };

/** 离开请求的结果。 */
export type PlayLeaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** 加入请求被受理后的回执。 */
export interface PlayJoinVerbAccepted {
  readonly offerId: string;
  readonly state: 'joining';
}

/** 离开请求被受理后的回执。 */
export interface PlayLeaveVerbAccepted {
  readonly state: 'leaving';
}
