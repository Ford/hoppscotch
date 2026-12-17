import { HoppCollection } from "@hoppscotch/data";
import type { TlsContext } from "../utils/tls/context";
import { HoppEnvPair, HoppEnvs } from "./request";

export type CollectionRunnerParam = {
  collections: HoppCollection[];
  envs: HoppEnvs;
  delay?: number;
  iterationData?: IterationDataItem[][];
  iterationCount?: number;
  legacySandbox: boolean;
  tls?: TlsContext;
};

export type HoppCollectionFileExt = "json";

// Indicates the shape each iteration data entry gets transformed into
export type IterationDataItem = Extract<HoppEnvPair, { value: string }>;
