interface Named {
  name: string;
  description: string;
}

interface ProjectDefaultKinds {
  memoryKinds: Named[];
  documentKinds: Named[];
  taskLabels: Named[];
}

const DEFAULT_KINDS: Record<"withRepository" | "withoutRepository", ProjectDefaultKinds> = {
  withRepository: {
    memoryKinds: [
      {
        name: "arch",
        description:
          'Component responsibilities, system boundaries and data flow. Answers "how does X fit into the system?".',
      },
      {
        name: "entity",
        description:
          'Domain objects: their fields, relationships and lifecycle. Answers "what is X and what does it hold?".',
      },
      {
        name: "flow",
        description: 'End-to-end processes step by step. Answers "how does X happen?".',
      },
      {
        name: "convention",
        description: "How code is written here: naming, patterns, error handling, testing setup.",
      },
    ],
    documentKinds: [
      { name: "spec", description: "What a feature does and why, agreed before building it." },
      {
        name: "use-case",
        description:
          "How a user reaches a goal with the product: the actor, the steps, and what happens when a step fails.",
      },
    ],
    taskLabels: [
      { name: "feature", description: "New behavior." },
      { name: "bug", description: "Something that does not work as intended." },
      { name: "chore", description: "Maintenance: dependencies, tooling, cleanup." },
    ],
  },
  withoutRepository: {
    memoryKinds: [],
    documentKinds: [
      { name: "decision", description: "A decision: what was decided, by whom, and why." },
      {
        name: "meeting-notes",
        description: "Notes from a discussion: who took part, what was said, what follows.",
      },
    ],
    taskLabels: [
      { name: "discussion", description: "An open conversation." },
      { name: "decision", description: "A question that needs a decision." },
    ],
  },
};

/** The kinds and labels seeded at creation, unless opted out. */
export function projectDefaultKinds(hasRepository: boolean): ProjectDefaultKinds {
  return hasRepository ? DEFAULT_KINDS.withRepository : DEFAULT_KINDS.withoutRepository;
}
