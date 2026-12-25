import { definePlugin } from "@alint-js/plugin";
import { behaviorRules } from "./behavior-rules.ts";
import {
  crossComponentContractSyncRule,
  noFakeBrowserOrPageExportsRule,
  noFlakyTimingOrSharedStateRule,
  noHandrolledStandinsRule,
  noTautologicalOrPaddingTestsRule,
  testObservableOutcomeRule,
} from "./semantic-rules.ts";
import {
  daemonEnvParityRule,
  noForbiddenTestPatternsRule,
  noTestOnlyTsExportsRule,
} from "./static-rules.ts";

export const bearbotStaticPlugin = definePlugin({
  rules: {
    "daemon-env-parity": daemonEnvParityRule,
    "no-forbidden-test-patterns": noForbiddenTestPatternsRule,
    "no-test-only-ts-exports": noTestOnlyTsExportsRule,
  },
});

export const bearbotSemanticPlugin = definePlugin({
  rules: {
    ...behaviorRules,
    "cross-component-contract-sync": crossComponentContractSyncRule,
    "no-fake-browser-or-page-exports": noFakeBrowserOrPageExportsRule,
    "no-flaky-timing-or-shared-state": noFlakyTimingOrSharedStateRule,
    "no-handrolled-standins": noHandrolledStandinsRule,
    "no-tautological-or-padding-tests": noTautologicalOrPaddingTestsRule,
    "test-observable-outcome": testObservableOutcomeRule,
  },
});
