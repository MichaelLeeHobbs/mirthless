/** The destination a channel answers from: by id in the editor, where names are being typed, and by name on the server (D-512). */
export interface ResponseDestination {
  /** Empty when the channel has no destination of that name. */
  readonly id: string;
  /** Empty for none chosen. */
  readonly name: string;
}

interface Destination {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly queueMode: string;
}

export interface ResponseDestinationProblem {
  /** An error keeps the channel from deploying. */
  readonly severity: 'error' | 'warning';
  readonly text: string;
}

export const NO_RESPONSE_DESTINATION: ResponseDestination = { id: '', name: '' };

/** Of two with the name the first, as the server takes it. */
const named = <D extends Destination>(name: string, destinations: readonly D[]): D | undefined =>
  (name === '' ? undefined : destinations.find((d) => d.name === name));

/** `heldId`: the destination the editor had chosen, which of two with the name is still the choice. */
export function storedResponseDestination(name: string | null, destinations: readonly Destination[], heldId = ''): ResponseDestination {
  const held = destinations.find((d) => d.id === heldId && d.name === name);
  return { id: (held ?? named(name ?? '', destinations))?.id ?? '', name: name ?? '' };
}

/** The choice with the name its destination has now. One whose destination is gone keeps the name it had. */
export function followedResponseDestination(choice: ResponseDestination, destinations: readonly Destination[]): ResponseDestination {
  return { id: choice.id, name: destinations.find((d) => d.id === choice.id)?.name ?? choice.name };
}

export function chosenResponseDestination<D extends Destination>(choice: ResponseDestination, destinations: readonly D[]): D | undefined {
  return destinations.find((d) => d.id === choice.id) ?? named(choice.name, destinations);
}

export function responseDestinationProblem(choice: ResponseDestination, destinations: readonly Destination[]): ResponseDestinationProblem | null {
  const chosen = chosenResponseDestination(choice, destinations);
  if (!chosen) {
    const missing = choice.name === ''
      ? 'Choose the destination whose answer the sender gets.'
      : `This channel has no destination "${choice.name}" to answer from. Choose another.`;
    return { severity: 'error', text: `${missing} Without one the channel does not deploy.` };
  }
  if (destinations.filter((d) => d.name === chosen.name).length > 1) {
    return { severity: 'warning', text: `More than one destination is named "${chosen.name}", and the channel uses only the first. Give each its own name.` };
  }
  const unanswered = (why: string): ResponseDestinationProblem =>
    ({ severity: 'warning', text: `"${chosen.name}" ${why}. The sender gets only what the source answers by itself.` });
  if (!chosen.enabled) return unanswered('is disabled, so there is no answer from it');
  if (chosen.queueMode === 'ALWAYS') return unanswered('always queues, so its answer comes after the sender has been answered');
  return null;
}
