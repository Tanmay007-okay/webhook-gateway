# webhook-gateway

A webhook gateway service.

## Repository Structure

```text
webhook-gateway/
├── api/
│   ├── src/                    # Application source code
│   ├── .env                    # Local environment variables (gitignored)
│   ├── .env.example            # Safe environment template (committed)
│   ├── package.json
│   ├── schema.sql              # Database schema
│   └── tsconfig.json
├── docs/
│   └── architecture.mmd        # Mermaid architecture flowchart
├── .gitignore
├── ARCHITECTURE.md
└── README.md
```

## Local Setup

1. Copy the environment template and fill in your local values:
   ```bash
   cp api/.env.example api/.env
   ```
2. Additional setup, database schema, and run commands will be added as the API is implemented.
