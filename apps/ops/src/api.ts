import type {
  BankChangeAnswer,
  FlagAnswer,
  HoldAnswer,
  RefundMethod,
  ReportAnswer,
  StopReason,
  OperatorGameView,
  OperatorLogView,
  OperatorMemberView,
  OperatorOrderView,
  OperatorPayoutView,
  SaleCountryInput,
  SaleCountryView,
  ServiceStopView,
  StopTarget,
  TodoView,
} from '@game-api/contracts';
import { call } from '@game-api/console/call';

const read = <T>(path: string, q = '') =>
  call<T>('GET', `/ops/api/${path}${q ? `?q=${encodeURIComponent(q)}` : ''}`);
const act = <T = null>(
  path: string,
  input: { reason: string; [key: string]: unknown } | { method: RefundMethod },
) => call<T>('POST', `/ops/api/${path}`, input);
const part = encodeURIComponent;

/** 開発者に伝える、止めたわけと直すところ。 */
export interface StopNote {
  because: StopReason;
  advice: string;
}

export const api = {
  me: () => read<{ name: string }>('me'),
  todos: async () => (await read<{ todos: TodoView[] }>('todos')).todos,
  orders: async (q: string) => (await read<{ orders: OperatorOrderView[] }>('orders', q)).orders,
  games: async (q: string) => (await read<{ games: OperatorGameView[] }>('games', q)).games,
  member: async (q: string) =>
    (await read<{ member: OperatorMemberView | null }>('members', q)).member,
  payouts: async () => (await read<{ payouts: OperatorPayoutView[] }>('payouts')).payouts,
  countries: async () => (await read<{ countries: SaleCountryView[] }>('countries')).countries,
  stops: async () => (await read<{ stops: ServiceStopView[] }>('stops')).stops,
  logs: async () => (await read<{ logs: OperatorLogView[] }>('logs')).logs,

  review: (provider: string, event: string, reason: string) =>
    act(`payments/${part(provider)}/${part(event)}/reviewed`, { reason }),
  refund: (id: string, reason: string) => act(`orders/${id}/refund`, { reason }),
  recordOtherRefund: (id: string, method: RefundMethod) => act(`orders/${id}/refunded`, { method }),
  reviewOrder: (id: string, reason: string) => act(`orders/${id}/reviewed`, { reason }),
  restoreShare: (id: string, reason: string) => act(`orders/${id}/restore`, { reason }),
  allowCard: (id: string, reason: string) => act(`orders/${id}/card`, { reason }),
  retryMail: (id: string, reason: string) => act(`mails/${id}/retry`, { reason }),
  reviewMail: (id: string, reason: string) => act(`mails/${id}/reviewed`, { reason }),
  sendPayout: (
    { id, bankChangedAt }: Pick<OperatorPayoutView, 'id' | 'bankChangedAt'>,
    reason: string,
  ) => act(`payouts/${id}/send`, { reason, bankChangedAt }),
  setSales: (id: string, on: boolean, reason: string) => act(`games/${id}/sales`, { on, reason }),
  settleHolds: (
    id: string,
    answer: HoldAnswer,
    seen: { until: string; stoppedAt: string | null },
    reason: string,
  ) => act(`games/${id}/holds`, { answer, ...seen, reason }),
  settleFlags: (id: string, answer: FlagAnswer, until: string, reason: string) =>
    act(`games/${id}/flags`, { answer, until, reason }),
  answerBank: (developerId: string, answer: BankChangeAnswer, at: string, reason: string) =>
    act(`developers/${developerId}/bank`, { answer, at, reason }),
  switchService: (target: StopTarget, on: boolean, reason: string) =>
    act(`stops/${target}`, { on, reason }),
  setCountry: (code: string, input: SaleCountryInput, reason: string) =>
    act(`countries/${part(code)}`, { ...input, reason }),
  /** restore は、止めたのが間違いだったので、返金した分の取り分も開発者に戻すとき。 */
  decideCheck: (
    { id, seen }: { id: string; seen: string },
    on: boolean,
    reason: string,
    more: { restore?: boolean } | StopNote = {},
  ) => act(`products/${id}/check`, { on, seen, reason, ...more }),
  repeatCheck: (id: string, reason: string) => act(`products/${id}/check/repeat`, { reason }),
  /** seen は、画面で見せた分。 */
  settleReports: (
    { id, seen }: { id: string; seen: string[] },
    answer: ReportAnswer,
    reason: string,
    note?: StopNote,
  ) => act(`products/${id}/reports`, { answer, seen, reason, ...note }),
  setLimit: (developerId: string, limit: number | null, reason: string) =>
    act(`developers/${developerId}/limit`, { limit, reason }),
  setPurchases: (id: string, on: boolean, reason: string) =>
    act(`members/${id}/purchases`, { on, reason }),
  setMember: (id: string, on: boolean, reason: string) =>
    act(`members/${id}/status`, { on, reason }),
  revealEmail: async (id: string, reason: string) =>
    (await act<{ email: string }>(`members/${id}/email`, { reason })).email,

  auth: <T>(step: string, input: Record<string, unknown> = {}) =>
    call<T>('POST', `/ops/auth/${step}`, input),
};
