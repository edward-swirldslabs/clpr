/**
 * Edge derivation: what one direction of a connection exercises.
 *
 * On the edge A→B, A's side builds a proof of A's state and B's side checks it. So an edge has
 * these capabilities, all derived and never declared:
 *
 *   - prover:   what builds the proof, named by A's `proof`;
 *   - verifier: what checks it, `<A's proof>@<host>`, where the host is the implementation B's
 *               CLPR service runs its verifiers in;
 *   - rotation: `followed` when B's trust anchor for A follows A's signing set, which
 *               ROTATION_FOLLOWED_ON says from A's `signers` and the verifier. Absent otherwise.
 *
 * The two directions of a connection are different edges, and usually run different code.
 * An edge is supported only when IMPLEMENTATIONS has an entry for both its prover and its
 * verifier: without one, nothing exists that could wire it. A route leg can require edge values
 * (`routes[].requires`), and binds only over an edge that provides every one: an edge value is
 * derived, so it is provided or absent, never unknown.
 */

import { IMPLEMENTATIONS, ROTATION_FOLLOWED_ON, type ValueOf } from "#catalog/capabilities.js";
import { resolveCapability, type FactSet } from "./facts.js";

/** The capabilities one direction of a connection provides. */
export interface Edge {
  prover: ValueOf<"prover">;
  verifier: ValueOf<"verifier">;
  /** Present when B's trust anchor for A follows A's signing set. */
  rotation?: ValueOf<"rotation">;
}

/** An edge that can't be derived, and why. */
export interface Unsupported {
  unsupported: string;
}

/** The host a CLPR service runs its verifiers in: the last segment of the service's value. */
export function hostOf(clprService: string): string {
  return clprService.split("/").at(-1) as string;
}

/** The value declared on a single-valued axis, or undefined when there is none (null) or the axis is undeclared. */
function single(facts: FactSet, axis: "proof" | "clpr-service" | "signers"): string | undefined {
  return facts[axis]?.[0];
}

/** Whether a destination running `verifier` holds an anchor that follows the signing set of a source with `signers`. */
function follows(signers: string | undefined, verifier: ValueOf<"verifier">): boolean {
  if (signers === undefined || !Object.hasOwn(ROTATION_FOLLOWED_ON, signers)) return false;
  return ROTATION_FOLLOWED_ON[signers as keyof typeof ROTATION_FOLLOWED_ON].includes(verifier);
}

/** The edge from the network with facts `a` to the one with facts `b`. */
export function deriveEdge(a: FactSet, b: FactSet): Edge | Unsupported {
  const proof = single(a, "proof");
  if (proof === undefined) return { unsupported: "the source declares no proof" };
  const service = single(b, "clpr-service");
  if (service === undefined) return { unsupported: "the destination declares no CLPR service" };
  if (!Object.hasOwn(IMPLEMENTATIONS.prover, proof)) return { unsupported: `no prover for ${proof}` };
  const verifier = `${proof}@${hostOf(service)}`;
  if (!Object.hasOwn(IMPLEMENTATIONS.verifier, verifier)) return { unsupported: `no verifier ${verifier}` };
  const edge: Edge = { prover: proof as Edge["prover"], verifier: verifier as Edge["verifier"] };
  if (follows(single(a, "signers"), edge.verifier)) edge.rotation = "followed";
  return edge;
}

export function isUnsupported(edge: Edge | Unsupported): edge is Unsupported {
  return "unsupported" in edge;
}

/** An edge as a fact set: every edge axis declared, with the value the edge derives on it, if any. */
export function edgeFacts(edge: Edge): FactSet {
  return { prover: [edge.prover], verifier: [edge.verifier], rotation: edge.rotation === undefined ? [] : [edge.rotation] };
}

/** The values an edge provides, as `axis:value`. */
export function edgeValues(edge: Edge): string[] {
  return Object.entries(edgeFacts(edge)).flatMap(([axis, values]) => (values ?? []).map((value) => `${axis}:${value}`));
}

/** Whether an edge provides every one of `refs`, the edge values a route leg requires. */
export function edgeHolds(edge: Edge, refs: readonly string[]): boolean {
  const facts = edgeFacts(edge);
  return refs.every((ref) => resolveCapability(facts, ref) === "provided");
}
