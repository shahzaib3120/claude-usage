// Provider registry. To add a provider (e.g. Anthropic), create a module that
// exports { id, name, keyHint, fetchUsage(key, { days }) } returning
// { currency, total, daily: [{date, value}], stats, breakdowns, warnings }
// and add it to this list.
import * as openai from './openai.js';

export const providers = Object.fromEntries([openai].map((p) => [p.id, p]));
