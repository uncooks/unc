import { MAX_PG_INTEGER, parseStoredSeq } from "@/lib/pg-limits";
import { slugFieldSchema } from "@/lib/slug-regex";

/** Every numeric URI segment maps to a positive Postgres `integer`. */
export const MAX_UNC_REF_NUMBER = MAX_PG_INTEGER;

const projectSlugSchema = slugFieldSchema(128);
const positiveDecimalSegment = /^[1-9]\d*$/;

export function isUncRefProjectSegment(value: string): boolean {
  return projectSlugSchema.safeParse(value).success;
}

/** A canonical positive decimal without a sign or leading zero. */
export function isUncRefNumberSegment(value: string): boolean {
  return positiveDecimalSegment.test(value) && parseStoredSeq(value) !== null;
}

/** Two canonical numeric segments joined on the version axis. */
export function isUncRefVersionSegment(value: string): boolean {
  const parts = value.split("-");
  return (
    parts.length === 2 &&
    isUncRefNumberSegment(parts[0] ?? "") &&
    isUncRefNumberSegment(parts[1] ?? "")
  );
}

export interface TaskUncRef {
  kind: "task";
  projectSlug: string;
  taskNumber: number;
}

export interface TodoUncRef {
  kind: "todo";
  projectSlug: string;
  taskNumber: number;
  todoSequence: number;
}

export interface DocumentUncRef {
  kind: "document";
  projectSlug: string;
  documentSequence: number;
}

export interface DocumentRevisionUncRef {
  kind: "documentRevision";
  projectSlug: string;
  documentSequence: number;
  revision: number;
}

export interface WireframeUncRef {
  kind: "wireframe";
  projectSlug: string;
  wireframeSequence: number;
}

export interface WireframeRevisionUncRef {
  kind: "wireframeRevision";
  projectSlug: string;
  wireframeSequence: number;
  revision: number;
}

/**
 * Exact document sources accepted by the task-ref transport. Proposal refs are
 * parsed here without adding them to the generic `read` union. Proposal reads
 * are registered only once proposal storage lands.
 */
export interface DocumentProposalUncRef {
  kind: "documentProposal";
  projectSlug: string;
  documentSequence: number;
  baseRevision: number | null;
  proposal: number;
}

export type DocumentTaskRefSource = DocumentRevisionUncRef | DocumentProposalUncRef;

export interface ArtifactUncRef {
  kind: "artifact";
  projectSlug: string;
  artifactSequence: number;
}

export interface PlanUncRef {
  kind: "plan";
  projectSlug: string;
  planSequence: number;
}

export interface PlanRevisionUncRef {
  kind: "planRevision";
  projectSlug: string;
  planSequence: number;
  revision: number;
}

export interface ResultUncRef {
  kind: "result";
  projectSlug: string;
  resultSequence: number;
}

export interface ResultAttemptUncRef {
  kind: "resultAttempt";
  projectSlug: string;
  resultSequence: number;
  attempt: number;
}

export interface ResultItemUncRef {
  kind: "resultItem";
  projectSlug: string;
  resultSequence: number;
  attempt: number;
  itemPosition: number;
}

export interface ValidationUncRef {
  kind: "validation";
  projectSlug: string;
  validationSequence: number;
}

export interface ValidationFindingUncRef {
  kind: "validationFinding";
  projectSlug: string;
  validationSequence: number;
  findingPosition: number;
}

/** One entry per provider-backed observation type segment. */
const OBSERVATION_PROVIDER_TABLE = { slack: true } as const;
export type UncRefObservationProvider = keyof typeof OBSERVATION_PROVIDER_TABLE;
export const UNC_REF_OBSERVATION_PROVIDERS = Object.freeze(
  Object.keys(OBSERVATION_PROVIDER_TABLE),
) as readonly UncRefObservationProvider[];

export interface ObservationUncRef {
  kind: "observation";
  projectSlug: string;
  provider: UncRefObservationProvider;
  observationSequence: number;
}

export type UncRef =
  | TaskUncRef
  | TodoUncRef
  | DocumentUncRef
  | DocumentRevisionUncRef
  | WireframeUncRef
  | WireframeRevisionUncRef
  | ArtifactUncRef
  | PlanUncRef
  | PlanRevisionUncRef
  | ResultUncRef
  | ResultAttemptUncRef
  | ResultItemUncRef
  | ValidationUncRef
  | ValidationFindingUncRef
  | ObservationUncRef;

interface VersionNumbers {
  sequence: number;
  version: number;
}

interface RefShapeDefinition {
  base: (projectSlug: string, sequence: number) => UncRef;
  version?: (projectSlug: string, sequence: number, version: number) => UncRef;
  child?: (projectSlug: string, sequence: number, child: number) => UncRef;
  versionChild?: (projectSlug: string, sequence: number, version: number, child: number) => UncRef;
}

/*
 * This table is the grammar. A base may have a version, a contained child, or
 * a child contained by its version. Parsing below handles those axes once.
 * Provider observations use the same base shape and come from the provider
 * table above.
 */
const REF_SHAPES = {
  task: {
    base: (projectSlug, taskNumber) => ({ kind: "task", projectSlug, taskNumber }),
    child: (projectSlug, taskNumber, todoSequence) => ({
      kind: "todo",
      projectSlug,
      taskNumber,
      todoSequence,
    }),
  },
  document: {
    base: (projectSlug, documentSequence) => ({
      kind: "document",
      projectSlug,
      documentSequence,
    }),
    version: (projectSlug, documentSequence, revision) => ({
      kind: "documentRevision",
      projectSlug,
      documentSequence,
      revision,
    }),
  },
  wireframe: {
    base: (projectSlug, wireframeSequence) => ({
      kind: "wireframe",
      projectSlug,
      wireframeSequence,
    }),
    version: (projectSlug, wireframeSequence, revision) => ({
      kind: "wireframeRevision",
      projectSlug,
      wireframeSequence,
      revision,
    }),
  },
  artifact: {
    base: (projectSlug, artifactSequence) => ({
      kind: "artifact",
      projectSlug,
      artifactSequence,
    }),
  },
  plan: {
    base: (projectSlug, planSequence) => ({ kind: "plan", projectSlug, planSequence }),
    version: (projectSlug, planSequence, revision) => ({
      kind: "planRevision",
      projectSlug,
      planSequence,
      revision,
    }),
  },
  result: {
    base: (projectSlug, resultSequence) => ({ kind: "result", projectSlug, resultSequence }),
    version: (projectSlug, resultSequence, attempt) => ({
      kind: "resultAttempt",
      projectSlug,
      resultSequence,
      attempt,
    }),
    versionChild: (projectSlug, resultSequence, attempt, itemPosition) => ({
      kind: "resultItem",
      projectSlug,
      resultSequence,
      attempt,
      itemPosition,
    }),
  },
  validation: {
    base: (projectSlug, validationSequence) => ({
      kind: "validation",
      projectSlug,
      validationSequence,
    }),
    child: (projectSlug, validationSequence, findingPosition) => ({
      kind: "validationFinding",
      projectSlug,
      validationSequence,
      findingPosition,
    }),
  },
} satisfies Record<string, RefShapeDefinition>;

type EntityTypeSegment = keyof typeof REF_SHAPES;
export type UncRefTypeSegment = EntityTypeSegment | UncRefObservationProvider;

function isEntityTypeSegment(value: string): value is EntityTypeSegment {
  return Object.hasOwn(REF_SHAPES, value);
}

export function isUncRefObservationProvider(value: string): value is UncRefObservationProvider {
  return Object.hasOwn(OBSERVATION_PROVIDER_TABLE, value);
}

function shapeForType(value: string): RefShapeDefinition | null {
  if (isEntityTypeSegment(value)) return REF_SHAPES[value];
  if (!isUncRefObservationProvider(value)) return null;
  return {
    base: (projectSlug, observationSequence) => ({
      kind: "observation",
      projectSlug,
      provider: value,
      observationSequence,
    }),
  };
}

function parseNumberSegment(value: string): number | null {
  if (!isUncRefNumberSegment(value)) return null;
  return parseStoredSeq(value);
}

function parseVersionSegment(value: string): VersionNumbers | null {
  if (!isUncRefVersionSegment(value)) return null;
  const [sequenceSegment = "", versionSegment = ""] = value.split("-");
  const sequence = parseStoredSeq(sequenceSegment);
  const version = parseStoredSeq(versionSegment);
  return sequence === null || version === null ? null : { sequence, version };
}

/** Parse one complete external entity name. Partial matches are never accepted. */
export function parseUncRef(value: string): UncRef | null {
  const match = /^unc:\/\/([^/]+)\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(value);
  if (!match) return null;

  const projectSlug = match[1] ?? "";
  const typeSegment = match[2] ?? "";
  const entitySegment = match[3] ?? "";
  const childSegment = match[4];
  if (!isUncRefProjectSegment(projectSlug)) return null;

  const shape = shapeForType(typeSegment);
  if (!shape) return null;
  const version = parseVersionSegment(entitySegment);
  if (version) {
    if (childSegment === undefined) {
      return shape.version?.(projectSlug, version.sequence, version.version) ?? null;
    }
    const child = parseNumberSegment(childSegment);
    if (child === null) return null;
    return shape.versionChild?.(projectSlug, version.sequence, version.version, child) ?? null;
  }

  const sequence = parseNumberSegment(entitySegment);
  if (sequence === null) return null;
  if (childSegment === undefined) return shape.base(projectSlug, sequence);
  const child = parseNumberSegment(childSegment);
  if (child === null) return null;
  return shape.child?.(projectSlug, sequence, child) ?? null;
}

/** Parse and re-render one exact revision-or-proposal source ref. */
export function parseDocumentTaskRefSource(value: string): DocumentTaskRefSource | null {
  const revision = parseUncRef(value);
  if (revision?.kind === "documentRevision") return revision;

  const match = /^unc:\/\/([^/]+)\/document\/([^/]+)\/proposal\/([^/]+)$/.exec(value);
  if (!match) return null;
  const projectSlug = match[1] ?? "";
  const subject = match[2] ?? "";
  const proposalSegment = match[3] ?? "";
  if (!isUncRefProjectSegment(projectSlug) || !isUncRefNumberSegment(proposalSegment)) {
    return null;
  }
  const [sequenceSegment, baseSegment, ...rest] = subject.split("-");
  if (
    rest.length > 0 ||
    !isUncRefNumberSegment(sequenceSegment ?? "") ||
    (baseSegment !== undefined && !isUncRefNumberSegment(baseSegment))
  ) {
    return null;
  }
  const documentSequence = parseStoredSeq(sequenceSegment ?? "");
  const baseRevision = baseSegment === undefined ? null : parseStoredSeq(baseSegment);
  const proposal = parseStoredSeq(proposalSegment);
  if (
    documentSequence === null ||
    proposal === null ||
    (baseRevision === null && baseSegment !== undefined)
  ) {
    return null;
  }
  const rendered = `unc://${projectSlug}/document/${String(documentSequence)}${
    baseRevision === null ? "" : `-${String(baseRevision)}`
  }/proposal/${String(proposal)}`;
  return rendered === value
    ? {
        kind: "documentProposal",
        projectSlug,
        documentSequence,
        baseRevision,
        proposal,
      }
    : null;
}

function formatRef(
  projectSlug: string,
  typeSegment: UncRefTypeSegment,
  sequence: number,
  version?: number,
  child?: number,
): string {
  if (!isUncRefProjectSegment(projectSlug)) throw new Error("Invalid UNC project slug");
  const numbers = [sequence, version, child].filter((value) => value !== undefined);
  if (numbers.some((value) => !isUncRefNumberSegment(String(value)))) {
    throw new RangeError(
      `UNC ref numbers must be integers from 1 to ${String(MAX_UNC_REF_NUMBER)}`,
    );
  }
  const entitySegment =
    version === undefined ? String(sequence) : `${String(sequence)}-${String(version)}`;
  return `unc://${projectSlug}/${typeSegment}/${entitySegment}${
    child === undefined ? "" : `/${String(child)}`
  }`;
}

export function formatTaskRef(projectSlug: string, taskNumber: number): string {
  return formatRef(projectSlug, "task", taskNumber);
}

export function formatTodoRef(
  projectSlug: string,
  taskNumber: number,
  todoSequence: number,
): string {
  return formatRef(projectSlug, "task", taskNumber, undefined, todoSequence);
}

export function formatDocumentRef(projectSlug: string, documentSequence: number): string {
  return formatRef(projectSlug, "document", documentSequence);
}

export function formatDocumentRevisionRef(
  projectSlug: string,
  documentSequence: number,
  revision: number,
): string {
  return formatRef(projectSlug, "document", documentSequence, revision);
}

export function formatWireframeRef(projectSlug: string, wireframeSequence: number): string {
  return formatRef(projectSlug, "wireframe", wireframeSequence);
}

export function formatWireframeRevisionRef(
  projectSlug: string,
  wireframeSequence: number,
  revision: number,
): string {
  return formatRef(projectSlug, "wireframe", wireframeSequence, revision);
}

export function formatDocumentProposalRef(
  projectSlug: string,
  documentSequence: number,
  proposal: number,
  baseRevision: number | null = null,
): string {
  const subjectRef =
    baseRevision === null
      ? formatDocumentRef(projectSlug, documentSequence)
      : formatDocumentRevisionRef(projectSlug, documentSequence, baseRevision);
  if (!isUncRefNumberSegment(String(proposal))) {
    throw new RangeError(
      `UNC ref numbers must be integers from 1 to ${String(MAX_UNC_REF_NUMBER)}`,
    );
  }
  return `${subjectRef}/proposal/${String(proposal)}`;
}

export function formatArtifactRef(projectSlug: string, artifactSequence: number): string {
  return formatRef(projectSlug, "artifact", artifactSequence);
}

export function formatPlanRef(projectSlug: string, planSequence: number): string {
  return formatRef(projectSlug, "plan", planSequence);
}

export function formatPlanRevisionRef(
  projectSlug: string,
  planSequence: number,
  revision: number,
): string {
  return formatRef(projectSlug, "plan", planSequence, revision);
}

export function formatResultRef(projectSlug: string, resultSequence: number): string {
  return formatRef(projectSlug, "result", resultSequence);
}

export function formatResultAttemptRef(
  projectSlug: string,
  resultSequence: number,
  attempt: number,
): string {
  return formatRef(projectSlug, "result", resultSequence, attempt);
}

export function formatResultItemRef(
  projectSlug: string,
  resultSequence: number,
  attempt: number,
  itemPosition: number,
): string {
  return formatRef(projectSlug, "result", resultSequence, attempt, itemPosition);
}

export function formatValidationRef(projectSlug: string, validationSequence: number): string {
  return formatRef(projectSlug, "validation", validationSequence);
}

export function formatValidationFindingRef(
  projectSlug: string,
  validationSequence: number,
  findingPosition: number,
): string {
  return formatRef(projectSlug, "validation", validationSequence, undefined, findingPosition);
}

export function formatObservationRef(
  projectSlug: string,
  provider: UncRefObservationProvider,
  observationSequence: number,
): string {
  return formatRef(projectSlug, provider, observationSequence);
}

/**
 * The project a labeled task pill points into: the slug of a canonical task ref
 * whose label hides it. Null for anything else, including a pill that shows
 * its own href (bare or unlabeled), since that text already names the project.
 */
export function labeledTaskRefProjectSlug(href: string, label: string): string | null {
  if (label === "" || label === href) return null;
  const ref = parseUncRef(href);
  return ref?.kind === "task" ? ref.projectSlug : null;
}

/** Whether a labeled task pill points outside the viewed project `contextSlug`. */
/**
 * Hover title of a pill into another project: the author's link title, else
 * the label, followed by the full slug the visible suffix may truncate.
 */
export function foreignRefPillTitle(
  label: string,
  projectSlug: string,
  authoredTitle: string | null,
): string {
  const lead = authoredTitle === null || authoredTitle === "" ? label : authoredTitle;
  return `${lead} · ${projectSlug}`;
}

export function isForeignTaskRefProject(
  refProjectSlug: string | null,
  contextSlug: string | null | undefined,
): boolean {
  return refProjectSlug !== null && contextSlug != null && refProjectSlug !== contextSlug;
}
