/** The specialists a group can hold: each member's name and what it contributes. */
export const participants: ReadonlyMap<string, string> = new Map([
  [
    'researcher',
    'You contribute evidence, concrete facts, and questions that need research.',
  ],
  [
    'engineer',
    'You contribute technical feasibility, architecture, and implementation consequences.',
  ],
  [
    'product',
    'You contribute user needs, product scope, adoption, and business value.',
  ],
  [
    'critic',
    'You contribute contradictions, risks, missing assumptions, and failure modes.',
  ],
  [
    'creative',
    'You contribute useful alternatives and ideas that the others are unlikely to surface.',
  ],
]);

/**
 * A member's inbox in one group, the whatsapp channel's address: the same
 * address reaches the same eve session, so each member of each group is one
 * session.
 */
export function memberAddress(group: string, member: string): string {
  return `${group}/${member}`;
}

/** The member an address names, its part after the group. */
export function addressedMember(address: string): string {
  return address.slice(address.lastIndexOf('/') + 1);
}
