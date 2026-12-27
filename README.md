# SIEM-AI

**AI-assisted Security Information and Event Management | Threat Detection | Graph-Based Security Analytics**

![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white) ![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white) ![Neo4j](https://img.shields.io/badge/Neo4j-4581C3?logo=neo4j&logoColor=white) ![LangGraph](https://img.shields.io/badge/LangGraph-AI%20Workflow-333333) ![Gemini](https://img.shields.io/badge/Gemini-AI%20Investigation-4285F4)

## Overview

SIEM-AI is a cybersecurity application designed to centralize security logs, identify suspicious activity, correlate security events and support evidence-based threat investigations. It combines relational storage, graph-based visualization and generative AI to help users and security administrators understand security events and investigate potential threats through a unified interface.

The project demonstrates practical concepts used in Security Operations Centers (SOCs), including log ingestion, alert triage, event correlation, role-based access control and MITRE ATT&CK-aligned investigation.

## Key Features

- **Log ingestion:** Upload security log files and process them into structured security records.
- **Threat detection and alerts:** Identify suspicious events and present security alerts with severity and supporting evidence.
- **Event correlation:** Explore relationships between security events and related entities using Neo4j.
- **AI-assisted investigation:** Generate evidence-grounded investigation recommendations using Google Gemini and LangGraph.
- **MITRE ATT&CK mapping:** Use recorded technique mappings to provide context for detected activity where available.
- **Interactive dashboards:** Explore security metrics, trends, alerts and graph visualizations through dedicated portals.
- **Role-based access:** Separate regular user access from administrative workflows.
- **Authentication:** Support password-based authentication, OAuth registration and OTP-based authentication flows.
- **Auditability:** Maintain security-related records and audit information in PostgreSQL.

## System Architecture

```mermaid
flowchart TD
    U[User Portal] --> API[FastAPI Backend]
    A[Admin Portal] --> API
    API --> AUTH[Authentication and Authorization]
    API --> ING[Log Ingestion and Processing]
    ING --> DET[Detection and Correlation]
    DET --> PG[(PostgreSQL)]
    PG --> SYNC[Graph Projection]
    SYNC --> NEO[(Neo4j)]
    PG --> INV[Authorized Investigation Evidence]
    INV --> LG[LangGraph Investigation Workflow]
    LG --> GEM[Google Gemini]
    GEM --> VAL[Evidence Validation]
    VAL --> API
    PG --> API
    NEO --> API
```

PostgreSQL serves as the primary relational data store. The default `GRAPH_BACKEND=neo4j` keeps the original asynchronous graph projection for local and research use. `GRAPH_BACKEND=postgres` derives the same bounded graph views from authorized PostgreSQL records for cloud deployments that reuse their managed PostgreSQL database.

AI investigations use authorized PostgreSQL evidence rather than directly querying Neo4j. Recommendations are read-only and do not automatically modify alerts, detection scores or remediation settings.

## Technology Stack

| Layer | Technology |
| --- | --- |
| Backend | Python, FastAPI, Uvicorn |
| Frontend | Web application, Vite development server |
| Relational database | PostgreSQL |
| Graph database | Neo4j, Cypher |
| Generative AI | Google Gemini API |
| AI orchestration | LangGraph |
| Security framework | MITRE ATT&CK |
| Local startup | PowerShell |

## Application Portals

### User Portal

Designed for users to upload logs, monitor their own security data, review alerts, explore visualizations and request AI-assisted investigations within their authorized scope.

### Admin Portal

Designed for authorized staff to monitor security activity, review alerts, analyze security trends, investigate correlated events and manage supported administrative workflows.

New regular-user registrations do not automatically receive administrative privileges.

## Security and Privacy

- Server-side authorization and role separation.
- User-scoped access to investigation evidence.
- Minimized AI inputs: raw logs, account identifiers, IP addresses and filenames remain local during the AI investigation workflow.
- Evidence validation for AI-generated recommendations.
- Request limits, scoped caching and graceful handling of AI quota exhaustion.
- Read-only AI recommendations with human oversight.

AI-generated findings are investigative assistance, not definitive proof of compromise. This project should not be treated as a production-certified security platform without additional security and operational validation.

## Getting Started

### Prerequisites

- Python and Node.js compatible with the repository's dependency manifests
- PostgreSQL
- Neo4j with Bolt connectivity enabled
- Google Gemini API key for AI-assisted investigations
- PowerShell for the Windows startup workflow

### Local Setup

1. Clone this repository using its GitHub clone URL and open the project directory.
2. Install backend and frontend dependencies using the dependency manifests included in the repository.
3. Configure the application's environment using its existing configuration files or environment template. Set the PostgreSQL connection, Neo4j connection and credentials, authentication settings and Gemini API key as required.
4. Start PostgreSQL and Neo4j and initialize the application database using the repository's setup or migration procedure.
5. From the project root, run the existing Windows startup script:

```powershell
.\start-siem.ps1
```

### Local Endpoints

| Service | Address |
| --- | --- |
| Frontend | http://localhost:5173 |
| Backend | http://localhost:8000 |
| FastAPI documentation | http://localhost:8000/docs |
| Neo4j Bolt (local default) | bolt://localhost:7687 |

Use the configured application credentials to sign in to the appropriate portal. Do not commit API keys, database passwords, authentication secrets, private logs or real user data to GitHub.

## How It Works

1. A user authenticates and uploads security logs.
2. The backend processes the logs and evaluates security events.
3. Structured records and generated alerts are stored in PostgreSQL.
4. Graph projection synchronizes relevant security entities and relationships to Neo4j.
5. Dashboards display available security metrics, alerts and graph data.
6. An authorized user can request an AI-assisted investigation based on available evidence.
7. The investigation workflow validates recommendations before presenting them for human review.

## Example Use Cases

- Investigating suspicious authentication activity.
- Reviewing security alerts and prioritizing events for investigation.
- Exploring relationships between correlated security events.
- Understanding recorded MITRE ATT&CK technique mappings.
- Generating evidence-based investigation recommendations.
- Demonstrating SOC workflows in a controlled educational environment.

## Testing and Validation

The project has undergone backend unit and integration testing, frontend unit testing and startup validation during development. Consult the repository's test configuration for the current commands and rerun the suites after making changes.

Recommended validation includes authorization boundaries, log processing, database connectivity, graph projection, alert visibility and AI evidence validation.

### Admin Portal performance target

Target 50 ms from navigation, filtering, search, chart range changes, or history retrieval to the browser rendering the corresponding data. Measure cold and warm interactions separately and report p50, p95, and p99. Bulk deletion, report generation, Neo4j synchronization, and new Gemini investigations may take longer. Track when the operation is accepted and when the work actually completes.

See the [Admin Portal browser baseline](docs/ADMIN_PORTAL_PERFORMANCE.md) for measured latency and verification limits.

## Future Enhancements

- Continuous ingestion from external security data sources.
- Expanded detection rules and threat intelligence enrichment.
- Enhanced graph synchronization monitoring and recovery.
- Improved notification and alert acknowledgement workflows.
- Large-volume ingestion benchmarks and scalability testing.
- Production deployment hardening and observability.

## Project Highlights

SIEM-AI brings together cybersecurity, full-stack development, relational and graph databases, and AI workflow orchestration. Its central design principle is to keep security evidence and access control within the application while using AI to assist, rather than replace, human security decisions.

## Disclaimer

This project is intended for educational, research and authorized security monitoring purposes. Use only data and systems that you are permitted to access.
