/**
 * Query-plan adapters (`application/vnd.pgrst.plan`).
 *
 * The engine-specific explainers live with the dialect specs
 * (`src/dialects/explain.ts`); this module keeps the stable import path.
 */
export {
  explainFor,
  type CommonPlanDocument,
  type DialectExplainer,
  type ExplainResult,
  type ExplainStatement,
  type PlanNode,
} from '../dialects/explain.js';
