import readline from 'node:readline';
import { PAST_INCIDENTS } from './data.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'it-incidents-mcp', version: '1.0.0' };

const TOOLS = [
  {
    name: 'list_incidents',
    description:
      'List recorded past IT incidents with optional severity (SEV-1, SEV-2, SEV-3) or service filter.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: {
          type: 'string',
          description: 'Optional severity filter such as SEV-1, SEV-2, or SEV-3.',
        },
        service: {
          type: 'string',
          description: 'Optional service name substring filter (e.g., checkout-api).',
        },
      },
    },
  },
  {
    name: 'search_incidents',
    description:
      'Search past IT incidents by symptoms, service name, error codes, root cause, resolution steps, or tags.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Free-text search keywords describing the issue, service, or symptom.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_incident',
    description:
      'Retrieve full details, root cause, and resolution steps for a specific IT incident by ID (e.g., INC-1042).',
    inputSchema: {
      type: 'object',
      properties: {
        incidentId: {
          type: 'string',
          description: 'Incident identifier such as INC-1042.',
        },
      },
      required: ['incidentId'],
    },
  },
];

function normalizeIncidentId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-');
}

function handleListIncidents(args) {
  const sevFilter = typeof args?.severity === 'string' ? args.severity.trim().toUpperCase() : '';
  const svcFilter = typeof args?.service === 'string' ? args.service.trim().toLowerCase() : '';

  const filtered = PAST_INCIDENTS.filter((inc) => {
    if (sevFilter && inc.severity.toUpperCase() !== sevFilter) return false;
    if (svcFilter && !inc.service.toLowerCase().includes(svcFilter)) return false;
    return true;
  }).map((inc) => ({
    id: inc.id,
    title: inc.title,
    severity: inc.severity,
    status: inc.status,
    service: inc.service,
    occurredAt: inc.occurredAt,
    durationMinutes: inc.durationMinutes,
    owner: inc.owner,
    summary: inc.summary,
  }));

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ count: filtered.length, incidents: filtered }),
      },
    ],
  };
}

function handleSearchIncidents(args) {
  const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
  if (!query) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'search_incidents requires a non-empty query string' }],
    };
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  const scored = PAST_INCIDENTS.map((inc) => {
    const haystack = [
      inc.id,
      inc.title,
      inc.service,
      inc.severity,
      inc.summary,
      inc.rootCause,
      ...inc.symptoms,
      ...inc.resolutionSteps,
      ...inc.tags,
    ]
      .join(' ')
      .toLowerCase();

    let score = haystack.includes(query) ? 5 : 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        score += 1;
      }
    }
    return { inc, score };
  })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ inc, score }) => ({
      id: inc.id,
      title: inc.title,
      severity: inc.severity,
      service: inc.service,
      status: inc.status,
      summary: inc.summary,
      rootCause: inc.rootCause,
      resolutionSteps: inc.resolutionSteps,
      relevanceScore: score,
    }));

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ query, count: scored.length, matches: scored }),
      },
    ],
  };
}

function handleGetIncident(args) {
  const requested = normalizeIncidentId(args?.incidentId);
  if (!requested) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'get_incident requires a non-empty incidentId' }],
    };
  }

  const found = PAST_INCIDENTS.find((inc) => inc.id.toUpperCase() === requested);
  if (!found) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Incident "${requested}" was not found. Available IDs: ${PAST_INCIDENTS.map((i) => i.id).join(', ')}`,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ...found }),
      },
    ],
  };
}

function writeResponse(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function writeError(id, code, message) {
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n',
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  // Notifications have no id and require no JSON-RPC response
  if (req.id === undefined || req.id === null) {
    return;
  }

  switch (req.method) {
    case 'initialize': {
      writeResponse(req.id, {
        protocolVersion: req.params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      break;
    }
    case 'ping': {
      writeResponse(req.id, {});
      break;
    }
    case 'tools/list': {
      writeResponse(req.id, { tools: TOOLS });
      break;
    }
    case 'tools/call': {
      const toolName = req.params?.name;
      const args = req.params?.arguments || {};
      if (toolName === 'list_incidents') {
        writeResponse(req.id, handleListIncidents(args));
      } else if (toolName === 'search_incidents') {
        writeResponse(req.id, handleSearchIncidents(args));
      } else if (toolName === 'get_incident') {
        writeResponse(req.id, handleGetIncident(args));
      } else {
        writeResponse(req.id, {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${String(toolName)}` }],
        });
      }
      break;
    }
    default: {
      writeError(req.id, -32601, `Method not found: ${String(req.method)}`);
      break;
    }
  }
});
