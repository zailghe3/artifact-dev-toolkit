import { Agent } from "undici";

const direct = new Agent();

/** Internal credentials must stay on the Swarm overlay even with an environment HTTP proxy. */
export const fetchSwarmRunner: typeof fetch = (input, init) => {
  const options: RequestInit & { dispatcher: Agent } = { ...init, dispatcher: direct };
  return fetch(input, options);
};
