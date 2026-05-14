# Demo 03: ECS Architecture — Components, Networking, High Availability & Scaling

## Overview

Before running your first ECS task in Demo 04, you need to understand
what ECS actually is — not just what to click, but how every component
works, why it exists, and how the pieces connect. Without this foundation,
ECS console steps are just a series of form fields. With it, every field
makes immediate sense.

**Real-world scenario:**
The *FinEdge* platform team is about to move from a standalone Docker
container (running locally) to a production-grade container orchestration
platform on AWS. Before anyone touches the ECS console, the team lead runs
an architecture session: what is ECS actually doing when you create a cluster,
define a task, and run a service? This demo is that session — captured as
a permanent reference document the entire team can return to.

**What this demo covers:**

- ECS in one mental model — orchestrator vs compute, what ECS does and does not do
- The two planes — control plane (free, AWS-managed) vs data plane (what you pay for)
- Every ECS component explained — cluster, task definition, task, service, container definition
- Four compute options — Fargate, EC2 launch type, ECS Managed Instances, ECS Anywhere
- The ECS Agent — what it does, how it communicates, visible on EC2 but hidden on Fargate
- Capacity providers — Fargate On-Demand, Fargate Spot, mixed strategies
- awsvpc networking — ENI per task, trunk ENI on EC2, VPC design for production
- High availability — multi-AZ architecture, self-healing, minimum viable HA configuration
- Scaling — three layers (task, compute, Fargate unlimited), target tracking flow
- Task lifecycle — every state from PROVISIONING to STOPPED with billing callouts
- Full request flow — from `aws ecs update-service` through Fargate to CloudWatch logs
- ECS vs Kubernetes — architecture comparison for teams coming from Kubernetes
- Cost architecture — where every dollar goes, optimisation levers

> **This demo has no AWS resources to create and no cleanup required.**
> It is a pure concepts and architecture reference. Every topic introduced
> here is referenced by name in Demo 04 (First Task) and Demo 05 (Service + ALB)
> — read this before starting Demo 04.


---

## Table of Contents

1. [ECS in One Mental Model](#1-ecs-in-one-mental-model)
2. [The Two Planes — Control Plane and Data Plane](#2-the-two-planes--control-plane-and-data-plane)
3. [ECS Components — Every Building Block Explained](#3-ecs-components--every-building-block-explained)
4. [Compute Options — Four Ways to Run Tasks](#4-compute-options--four-ways-to-run-tasks)
5. [The ECS Agent — Deep Dive](#5-the-ecs-agent--deep-dive)
6. [Capacity Providers — How ECS Manages Compute](#6-capacity-providers--how-ecs-manages-compute)
7. [Networking Architecture — awsvpc Under the Hood](#7-networking-architecture--awsvpc-under-the-hood)
8. [High Availability Architecture](#8-high-availability-architecture)
9. [Scaling Architecture](#9-scaling-architecture)
10. [Task Lifecycle — Every State Explained](#10-task-lifecycle--every-state-explained)
11. [How ECS Components Interwork — Full Request Flow](#11-how-ecs-components-interwork--full-request-flow)
12. [ECS vs Kubernetes — Architecture Comparison](#12-ecs-vs-kubernetes--architecture-comparison)
13. [Cost Architecture — Where Every Dollar Goes](#13-cost-architecture--where-every-dollar-goes)
14. [Lessons Learned](#14-lessons-learned)

---

## 1. ECS in One Mental Model

Before any detail, the most important conceptual distinction:

```
┌─────────────────────────────────────────────────────────────────────┐
│                                                                     │
│   ECS  =  The ORCHESTRATOR (the brain)                              │
│                                                                     │
│   ECS decides:                                                      │
│     · WHAT to run        (task definition)                          │
│     · HOW MANY to run    (service desired count)                    │
│     · WHERE to run       (placement, AZ balancing)                  │
│     · WHEN to replace    (health check, circuit breaker)            │
│     · HOW to route       (ALB target group registration)            │
│                                                                     │
│   ECS does NOT:                                                      │
│     · Provide the compute (that is Fargate or EC2)                  │
│     · Store images        (that is ECR)                             │
│     · Route traffic       (that is ALB)                             │
│     · Store logs          (that is CloudWatch)                      │
│     · Manage secrets      (that is Secrets Manager)                 │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│                                                                     │
│   FARGATE  =  One compute option (the muscle)                       │
│                                                                     │
│   Fargate:                                                          │
│     · Provisions the actual compute per task                        │
│     · Manages the underlying host (invisible to you)                │
│     · Bills per vCPU-second and GB-second                           │
│                                                                     │
│   Fargate does NOT:                                                  │
│     · Schedule or orchestrate anything                              │
│     · Know about services, desired counts, or ALBs                  │
│     · Exist independently of ECS (or EKS)                           │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘

Analogy:
  ECS    = Restaurant manager (decides what goes to which table)
  Fargate = The kitchen (does the actual cooking)
  EC2    = A kitchen you own and maintain yourself
  Tasks  = The dishes being prepared
  Service = Standing order for "always have 3 dishes of type X ready"
```

---

## 2. The Two Planes — Control Plane and Data Plane

Every distributed system has a control plane (management) and a data plane
(execution). Understanding this split is essential for ECS.

```
┌─────────────────────────────────────────────────────────────────────┐
│  ECS CONTROL PLANE (always AWS-managed — you never touch this)      │
│                                                                     │
│  Components:                                                        │
│    Cluster Manager    → maintains cluster state, membership         │
│    Scheduler          → decides which task goes where               │
│    Placement Engine   → evaluates placement constraints and strategies│
│    Service Scheduler  → maintains desired count, manages deploys    │
│    Health Monitor     → tracks task health, triggers replacements   │
│    API Gateway        → the ECS API endpoint you call (aws ecs ...) │
│                                                                     │
│  Location: AWS-managed, multi-AZ, not in your VPC                  │
│  Access:   https://ecs.<region>.amazonaws.com (HTTPS API)           │
│  Cost:     Free — no charge for the control plane itself            │
│                                                                     │
│  Analogy: The airport control tower                                 │
│    It tells planes where to go but does not fly them                │
└─────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────┐
│  ECS DATA PLANE (where your containers actually run)                │
│                                                                     │
│  Option A — Fargate data plane:                                     │
│    AWS-managed micro-VMs, provisioned per task on demand            │
│    Invisible to you — you specify CPU/memory, AWS handles the rest  │
│    Lives in your VPC (awsvpc networking)                            │
│                                                                     │
│  Option B — EC2 data plane:                                         │
│    EC2 instances you provision and manage                           │
│    ECS Agent runs on each instance (links data plane to control)   │
│    Lives in your VPC (your instances, your subnets)                 │
│                                                                     │
│  Option C — ECS Managed Instances data plane (Sept 2025):          │
│    AWS-managed EC2 instances (AWS handles patching/provisioning)    │
│    You get EC2 instance types; AWS manages the fleet                │
│    Hybrid between Fargate and self-managed EC2                      │
│                                                                     │
│  Cost: You pay for the data plane (Fargate per-second or EC2 hourly)│
└─────────────────────────────────────────────────────────────────────┘

Communication between planes:

  EC2 launch type:
    ECS Agent on EC2 → HTTPS → ECS Control Plane API
    ECS Agent polls for tasks to run and reports health/status back

  Fargate:
    AWS-internal channel (not visible, no agent you manage)
    ECS Control Plane → AWS Fargate infrastructure directly

  In both cases:
    Your code running in containers → HTTPS → AWS services (ECR, S3, etc.)
    Your containers never talk directly to the ECS control plane
```

---

## 3. ECS Components — Every Building Block Explained

### 3.1 Cluster

```
What it is:
  A logical namespace and grouping construct
  The top-level resource in ECS — everything runs inside a cluster

What it does:
  Groups tasks and services for management and visibility
  Holds capacity provider associations (Fargate, FARGATE_SPOT, EC2 ASGs)
  Provides a namespace for Service Connect (service discovery)
  Unit of Container Insights monitoring

What it does NOT do:
  Provision compute (Fargate or EC2 do that)
  Provide networking (VPC does that)
  Store images (ECR does that)

One cluster can contain:
  Multiple services (each managing multiple tasks)
  Multiple standalone tasks
  Multiple capacity providers (Fargate + EC2 simultaneously)
  Multiple task definition families

Naming and organisation:
  Common patterns:
    One cluster per environment:  prod-cluster, staging-cluster, dev-cluster
    One cluster per application:  payments-cluster, ledger-cluster
    One shared cluster:          finedge-cluster (all services, all envs)
  AWS recommendation: start with one cluster, split as needed for isolation
```

### 3.2 Task Definition

```
What it is:
  An immutable, versioned JSON document — the blueprint for a task
  Think of it as a docker-compose.yml expressed as a versioned AWS resource

What it contains:
  family              → name shared across all revisions
  revision            → auto-incremented integer (immutable once set)
  requiresCompatibilities → [FARGATE] or [EC2] or both
  networkMode         → awsvpc (required for Fargate), bridge, host, none
  cpu / memory        → task-level resource reservation
  executionRoleArn    → role for ECS infrastructure (image pull, logs)
  taskRoleArn         → role for your application code
  runtimePlatform     → OS family and CPU architecture
  containerDefinitions → array of container specifications:
    name, image, essential, portMappings, environment, secrets,
    logConfiguration, healthCheck, restartPolicy, mountPoints, ...
  volumes             → EFS mounts, bind mounts, ephemeral storage

Versioning behaviour:
  Every change creates a new revision — you cannot edit an existing one
  finedge-ledger-api:1  → first registration
  finedge-ledger-api:2  → changed image tag → new revision
  finedge-ledger-api:1  → still exists, unchanged, can roll back to it
  ACTIVE status: can be used to launch tasks
  INACTIVE status: deregistered, cannot launch new tasks, existing continue

Relationship to tasks:
  Task definition : task  =  pod spec : pod  (Kubernetes analogy)
  One task definition → many running task instances
```

### 3.3 Task

```
What it is:
  A running instance of a task definition
  The atomic unit of ECS — one or more containers running together
  Equivalent to a Kubernetes pod

Characteristics:
  Ephemeral by default — when it stops, it is gone
  Gets its own ENI (awsvpc) with a private IP from your subnet
  All containers in a task share:
    · Network namespace (same IP, same ports — cannot share port numbers)
    · Storage volumes (if mounted)
    · Task lifecycle (task stops when essential container stops)
  Each container has its own:
    · CPU and memory allocation (within task limits)
    · Log stream
    · Health check

Lifecycle:
  PROVISIONING → PENDING → RUNNING → STOPPING → STOPPED
  (detailed in Section 10)

Standalone task vs service-managed task:
  Standalone: you run it once, it runs until it stops or you stop it
  Service-managed: the service scheduler maintains N copies, replaces stopped ones
```

### 3.4 Service

```
What it is:
  A long-running managed group of tasks
  The ECS equivalent of a Kubernetes Deployment

What it does:
  Maintains exactly desiredCount tasks running at all times
  Replaces a stopped/failed task within seconds
  Manages rolling deploys (start new tasks before stopping old ones)
  Registers/deregisters tasks with ALB target groups automatically
  Applies circuit breaker logic to detect and roll back bad deploys
  Integrates with Application Auto Scaling for dynamic scaling

Key configuration:
  desiredCount             → how many task instances to maintain
  taskDefinition           → which task definition (and revision) to run
  launchType               → FARGATE, EC2, or EXTERNAL
  deploymentConfiguration  → rolling update settings (min%, max%)
  deploymentCircuitBreaker → failure detection and rollback
  loadBalancers            → ALB/NLB target group associations
  networkConfiguration     → VPC subnets and security groups
  serviceConnectConfiguration → service discovery namespace

Service types:
  REPLICA  → maintains N identical task copies (most common)
  DAEMON   → runs exactly one task on every EC2 instance in the cluster
             (used for monitoring agents, log forwarders on EC2 launch type)
             Not available for Fargate
```

### 3.5 Container Definition

```
The specification for a single container within a task definition.
Multiple containers can exist in one task definition (sidecar pattern).

Essential vs non-essential containers:
  essential: true   → task stops if this container stops (any exit code)
  essential: false  → other containers continue if this one stops

  Example: main app (essential) + log shipper sidecar (non-essential)
  If log shipper crashes → main app keeps running
  If main app crashes → task stops (and service scheduler replaces it)

Port mappings (awsvpc mode):
  containerPort: 3000  → the port the container listens on
  No hostPort needed   → each task has its own ENI with its own IP
  All containers in the task share the same IP address
  → Two containers cannot both listen on port 3000 in the same task

restartPolicy (2024+):
  enabled: true → ECS restarts the container on non-zero exit without replacing the task
  ignoredExitCodes: [0] → clean exit is not restarted
  restartAttemptPeriod: 180 → give up after repeated failures within 3 minutes
  Kubernetes equivalent: restartPolicy: Always on a pod
```

---

## 4. Compute Options — Four Ways to Run Tasks

### 4.1 AWS Fargate (Serverless)

```
How it works:
  You specify: CPU units + memory MB in the task definition
  ECS control plane receives the run-task or service request
  AWS provisions a dedicated micro-VM sized exactly for your task
  The micro-VM boots, pulls your image, starts your container
  You never see the host — no SSH, no instance ID in EC2 console

What AWS manages for you:
  · Host OS patching and security updates
  · Container runtime (Docker/containerd)
  · Kernel and hypervisor
  · Host-level networking infrastructure
  · ECS Agent equivalent (built into Fargate platform)

What you manage:
  · Container image and Dockerfile
  · Task definition (CPU, memory, IAM roles, ports)
  · VPC networking (subnets, security groups)
  · Application code and dependencies

Fargate platform versions:
  LATEST     → current stable version (1.4.0 as of 2026) — always use this
  1.4.0      → specific version — avoid pinning (deprecated versions require migration)
  1.3.0      → deprecated — do not use

Fargate isolation model:
  Each task runs in a dedicated micro-VM (not shared with other customers)
  Kernel-level isolation between tasks
  Even tasks in the same account/cluster run in separate micro-VMs
  This is stronger isolation than container-only (shared kernel) approaches

Fargate valid CPU/memory combinations:
  0.25 vCPU → 0.5, 1, 2 GB
  0.5 vCPU  → 1, 2, 3, 4 GB
  1 vCPU    → 2, 3, 4, 5, 6, 7, 8 GB
  2 vCPU    → 4–16 GB (1 GB increments)
  4 vCPU    → 8–30 GB (1 GB increments)
  8 vCPU    → 16–60 GB (4 GB increments)
  16 vCPU   → 32–120 GB (8 GB increments)

Best for:
  · Unpredictable or variable traffic
  · Teams without dedicated infrastructure expertise
  · Microservices with different resource needs per service
  · Dev/test environments
  · New ECS workloads — the default choice
```

### 4.2 EC2 Launch Type (Self-Managed)

```
How it works:
  You provision EC2 instances using an ECS-optimised AMI
  (or manually install the ECS Agent on any Amazon Linux instance)
  The ECS Agent on each instance registers it with the cluster
  ECS scheduler places tasks on instances that have enough resources
  You are responsible for the EC2 fleet: patching, scaling, AMI updates

What you manage:
  · EC2 instances (instance type, AMI, Auto Scaling Group)
  · OS patching and security hardening
  · ECS Agent version updates
  · Cluster capacity (enough instances for peak load)

ECS-optimised AMI:
  AWS provides a pre-built AMI with:
  · Amazon Linux 2023
  · Docker/containerd runtime
  · ECS Agent (latest version at AMI build time)
  · CloudWatch agent
  New AMI versions released regularly as ECS Agent updates

Instance registration:
  ECS Agent → sends available CPU + memory + instance attributes
           → ECS registers the instance as a cluster member
           → Scheduler can now place tasks on this instance

Task placement:
  Scheduler evaluates: which registered instances have enough CPU + memory?
  Placement strategies:
    spread   → distribute tasks across AZs and instances (high availability)
    binpack  → pack tasks tightly to minimise instance count (cost optimised)
    random   → random placement (rarely useful in production)
  Placement constraints:
    memberOf → place only on instances matching an expression
               e.g. "attribute:ecs.instance-type =~ t3.*"
    distinctInstance → each task on a different instance

Best for:
  · Consistent, high-volume workloads (reserved instances save ~40%)
  · GPU workloads (g4dn, p3 instance types)
  · Windows containers
  · Applications requiring specific instance types or local NVMe storage
  · Large-scale deployments where EC2 Savings Plans apply
```

### 4.3 ECS Managed Instances (September 2025 — New)

```
The problem it solves:
  Fargate: fully managed but limited to standard instance types, no GPU
  EC2:     full flexibility but you manage the fleet (patching, scaling)
  Gap:     GPU workloads, custom instance types, without fleet management

How it works:
  You create an ECS Managed Instances capacity provider
  AWS provisions and manages the EC2 instances in your account
  You specify workload requirements (CPU, memory, GPU if needed)
  AWS selects the most cost-optimised instance types automatically
  AWS handles: patching, replacement, AZ distribution, bin-packing

What you still control:
  · VPC and subnet selection
  · IAM roles and security groups
  · Task definitions (same as EC2 launch type)
  · Desired task count via services

Key difference from Fargate:
  Fargate: micro-VM per task (strongest isolation, fixed instance types)
  Managed Instances: AWS-managed EC2 instances shared across your tasks
                     (multiple tasks on one managed instance, like self-managed EC2)
                     Enables GPU, more instance type flexibility

Key difference from EC2 launch type:
  EC2: you choose, patch, and scale the instances
  Managed Instances: AWS does all of that — you just define workloads

Bin-packing behaviour:
  When 4 tasks are launched:
    ECS places tasks on existing managed instances first (bin-pack)
    For tasks that don't fit: ECS launches new managed instances
    New instances sized to fit the remaining tasks exactly
    Instances distributed across AZs for availability
    Unused instances terminated automatically when tasks stop

Best for:
  · GPU workloads (ML inference, video processing)
  · Workloads needing specific EC2 instance families without fleet management
  · Teams wanting EC2 pricing/flexibility with Fargate-like operations
```

### 4.4 ECS Anywhere (External)

```
Runs ECS tasks on your own servers — on-premises, in other clouds,
or on any x86/ARM machine.

How it works:
  Install the ECS Agent + AWS SSM Agent on any server
  Server registers with ECS as an EXTERNAL instance
  ECS schedules tasks to it just like an EC2 instance

Use cases:
  · Regulated industries where data cannot leave on-premises
  · Hybrid cloud: some services on-prem, some in AWS
  · Low-latency edge deployments close to users or equipment

Not covered in this demo series (AWS-only focus).
```

### 4.5 Compute Option Comparison

```
┌─────────────────────┬──────────────┬─────────────┬──────────────────┐
│                     │  Fargate     │  EC2        │  Managed         │
│                     │  (serverless)│  (self-mgd) │  Instances       │
├─────────────────────┼──────────────┼─────────────┼──────────────────┤
│ Infrastructure mgmt │ AWS          │ You         │ AWS              │
│ OS patching         │ AWS          │ You         │ AWS              │
│ Scaling compute     │ Automatic    │ You (ASG)   │ Automatic        │
│ Instance types      │ Fixed combos │ Any EC2     │ AWS selects      │
│ GPU support         │ ❌           │ ✅          │ ✅               │
│ Windows containers  │ ✅           │ ✅          │ ✅               │
│ Task isolation      │ micro-VM     │ Container   │ Container        │
│ Billing unit        │ per-second   │ per-hour    │ per-second       │
│ Spot pricing        │ ✅ (70% off) │ ✅          │ ✅               │
│ Reserved pricing    │ Savings Plans│ RIs + SPs   │ Savings Plans    │
│ ECS Agent visible   │ ❌ (hidden)  │ ✅          │ ❌ (hidden)      │
│ Best for            │ Most new     │ High-volume │ GPU / custom     │
│                     │ workloads    │ steady-state│ types + no-ops   │
└─────────────────────┴──────────────┴─────────────┴──────────────────┘
```

---

## 5. The ECS Agent — Deep Dive

### 5.1 What Is the ECS Agent?

The ECS Agent is the **bridge between your EC2 instances and the ECS
control plane**. It is an open-source Go application that runs as a
daemon on every EC2 instance in your cluster.

```
GitHub: https://github.com/aws/amazon-ecs-agent
License: Apache 2.0
Language: Go
Runs as: Docker container (or system daemon on ECS-optimised AMI)

On Fargate:
  The ECS Agent equivalent is built into the Fargate platform
  It is not visible to you and you cannot configure it directly
  AWS updates it automatically with platform version updates

On EC2 launch type:
  Runs on every instance in the cluster
  You are responsible for keeping it updated
  Check status: sudo systemctl status ecs
  Logs: /var/log/ecs/ecs-agent.log
```

### 5.2 What the ECS Agent Does

```
Responsibility 1 — Instance Registration:
  On startup: queries IMDS for instance metadata (instance ID, AZ, attributes)
  Registers instance with ECS control plane:
    "I am i-0abc123 in us-east-1a, I have 4096 CPU units and 8192 MB RAM"
  ECS control plane now knows this instance exists and can schedule tasks

Responsibility 2 — Task Launching:
  Polls ECS control plane for tasks to run (long-polling, ~20s intervals)
  Receives: "Run task finedge-ledger-api:1 on this instance"
  Pulls the container image from ECR (using executionRoleArn)
  Starts the container(s) via Docker/containerd
  Reports task status back to ECS control plane

Responsibility 3 — Health Monitoring:
  Runs container health checks (CMD-SHELL commands defined in task definition)
  Reports container health to ECS (HEALTHY, UNHEALTHY, UNKNOWN)
  If unhealthy: triggers restartPolicy (restart container) or task replacement

Responsibility 4 — Resource Tracking:
  Tracks CPU and memory consumed by each task
  Reports available capacity to ECS control plane
  Control plane uses this to decide where to place new tasks

Responsibility 5 — Log Routing:
  Intercepts container stdout/stderr
  Routes to configured log drivers (awslogs → CloudWatch, splunk, fluentd)
  With awslogs: sends each log line to the configured CloudWatch log group

Responsibility 6 — Credential Injection (ECS tasks):
  Calls STS to assume the taskRoleArn
  Generates a unique UUID path: /v2/credentials/<uuid>
  Serves credentials at: http://169.254.170.2/v2/credentials/<uuid>
  Injects AWS_CONTAINER_CREDENTIALS_RELATIVE_URI into the task container
  Refreshes credentials before they expire (~every 6 hours)

Responsibility 7 — Graceful Shutdown (SIGTERM handling):
  When ECS stops a task: sends SIGTERM to the container process
  Default stop timeout: 30 seconds
  Container has 30 seconds to finish in-flight requests and exit cleanly
  After timeout: SIGKILL is sent (forced termination)
  stopTimeout configurable per container in task definition (up to 120s)
```

### 5.3 ECS Agent Communication Pattern

```
EC2 Instance                            ECS Control Plane
─────────────                           ─────────────────

ECS Agent
    │
    │ 1. Register instance
    │    POST /v1/credentials (instance IAM role for Agent auth)
    │    PUT  /api/container/startupdata (instance metadata)
    ├──────────────────────────────────────────────────────►
    │
    │ 2. Poll for tasks (long poll, 20s timeout)
    │    GET /api/v1/tasks
    ├──────────────────────────────────────────────────────►
    │
    │                            3. Task assignment returned
    │◄─────────────────────────────────────────────────────
    │    { taskArn, taskDefinition, overrides }
    │
    │ 4. Pull image (uses executionRoleArn → ECR auth)
    │    docker pull <ecr-uri>/finedge/ledger-api:v1.0.0
    ├──────────────────────────────────────────────────────► ECR
    │
    │ 5. Start container
    │    docker run (or containerd equivalent)
    │
    │ 6. Report task status
    │    PUT /api/v1/tasks (status: RUNNING)
    ├──────────────────────────────────────────────────────►
    │
    │ 7. Continuous health reporting (every 20s)
    │    PUT /api/v1/tasks (health: HEALTHY/UNHEALTHY)
    ├──────────────────────────────────────────────────────►

All communication is HTTPS outbound from the EC2 instance.
The ECS Agent never accepts inbound connections.
Firewall requirement: allow HTTPS (443) outbound from EC2 instances.
```

### 5.4 ECS Agent on Fargate — Invisible but Present

```
On Fargate, an equivalent of the ECS Agent runs inside the micro-VM
but is completely invisible to you:

  · No systemctl status ecs on Fargate
  · No /var/log/ecs/ecs-agent.log on Fargate
  · AWS updates it with every Fargate platform version update
  · Runs with stronger internal isolation than EC2 ECS Agent

The Fargate "agent" performs the same responsibilities:
  · Registers the micro-VM with the ECS control plane
  · Pulls the image (using executionRoleArn)
  · Starts your container
  · Serves the credential endpoint (169.254.170.2)
  · Routes logs to CloudWatch
  · Reports health to ECS

You interact with Fargate outcomes, never with the agent directly.
```

---

## 6. Capacity Providers — How ECS Manages Compute

### 6.1 What Is a Capacity Provider?

```
A capacity provider is the abstraction between ECS workloads and compute.
It defines HOW ECS should manage the underlying compute for a cluster.

Without capacity providers (legacy):
  You manually specify launchType: FARGATE or EC2 per task/service
  ECS has no ability to split traffic between Fargate and Fargate Spot
  ECS has no automatic scaling of EC2 clusters

With capacity providers:
  You define strategies: "use 80% Fargate On-Demand, 20% Fargate Spot"
  ECS automatically handles the compute provisioning behind the strategy
  EC2 Auto Scaling Groups can be managed automatically (managed scaling)
```

### 6.2 Built-In Capacity Providers

```
Every ECS cluster automatically has two built-in capacity providers:

FARGATE:
  · Standard Fargate on-demand compute
  · Guaranteed availability — no interruptions
  · Higher cost than Fargate Spot
  · Use for: production workloads, anything requiring continuity

FARGATE_SPOT:
  · Spare Fargate capacity at up to 70% discount
  · Can be interrupted with 2-minute warning (SIGTERM sent)
  · AWS reclaims the capacity when demand rises
  · Use for: batch jobs, CI/CD agents, dev/test, fault-tolerant workloads
  · NOT for: databases, in-memory session stores, long-running streams

You add EC2 capacity providers by creating Auto Scaling Group CPs:
  · Associate an EC2 Auto Scaling Group with ECS
  · ECS can manage scaling of the ASG automatically (managed scaling)
  · ECS Managed Instances CP (new 2025) — AWS manages the EC2 fleet
```

### 6.3 Capacity Provider Strategy

```
A strategy defines how tasks are distributed across capacity providers.
Set at the cluster level (default) or per-service.

Example — mixed Fargate strategy:
  [
    { capacityProvider: "FARGATE",       weight: 1, base: 1 },
    { capacityProvider: "FARGATE_SPOT",  weight: 3, base: 0 }
  ]

  base: 1 → always run at least 1 task on FARGATE (guaranteed)
  weight: 1 vs 3 → for every 1 task on FARGATE, run 3 on FARGATE_SPOT
  With desiredCount=4: 1 on FARGATE (base), 3 on FARGATE_SPOT

Example — pure Fargate On-Demand:
  [{ capacityProvider: "FARGATE", weight: 1 }]
  All tasks use standard Fargate — simplest, most reliable

Example — cost-optimised with safety:
  [
    { capacityProvider: "FARGATE",      weight: 1, base: 2 },
    { capacityProvider: "FARGATE_SPOT", weight: 4, base: 0 }
  ]
  Always keep 2 On-Demand tasks (base=2) — minimum guaranteed capacity
  Scale-out tasks go to Fargate Spot — 4x more Spot than On-Demand
  Protects against complete Spot interruption while saving 70% on scale-out
```

---

## 7. Networking Architecture — awsvpc Under the Hood

### 7.1 Why awsvpc and Not bridge or host?

```
Docker default network mode: bridge
  Multiple containers share one host network interface
  Docker creates virtual bridges (docker0) and iptables rules
  Containers get a secondary IP on the virtual bridge (172.17.x.x)
  Port conflicts: two containers cannot listen on the same host port
  Security: security groups apply at the host (instance) level, not container

ECS Fargate: awsvpc (mandatory)
ECS EC2 recommended: awsvpc (bridge also works but awsvpc is preferred)

awsvpc model:
  Each task gets its own ENI (Elastic Network Interface)
  Each task has its own private IP address from your VPC subnet
  Security groups attach directly to the task's ENI (not the host)
  Same security model as EC2 instances — per-task firewall rules
  VPC Flow Logs capture per-task traffic

Benefits:
  · No port conflicts: Task A port 3000 and Task B port 3000 coexist
  · Per-task security groups: Task A has different inbound rules than Task B
  · Per-task VPC Flow Logs: see exactly which task sent which traffic
  · Simpler mental model: tasks are first-class VPC citizens like EC2 instances
```

### 7.2 What Happens When a Task Starts (awsvpc)

```
ECS Control Plane receives: "run task finedge-ledger-api:1"
│
Step 1: ENI provisioning
│  ECS calls VPC API to create an ENI in the specified subnet
│  ENI gets a private IP from the subnet CIDR pool
│  ENI is tagged with the task ARN for tracking
│  If assignPublicIp=ENABLED: AWS also assigns an ephemeral public IP
│
Step 2: Security group attachment
│  The security group specified in networkConfiguration is attached to the ENI
│  Inbound/outbound rules are now active on this ENI
│
Step 3: ENI attached to the micro-VM (Fargate) or EC2 instance
│  For Fargate: ENI attached to the dedicated micro-VM
│  For EC2: ENI attached to the EC2 host (via trunk ENI — see below)
│
Step 4: Task container starts
│  Container gets the ENI's private IP as its own IP address
│  Container can now receive traffic on its configured ports
│  Container can make outbound calls using the ENI
│
Step 5: Task registers with ALB (if service has load balancer)
│  ECS calls ALB API to register the task's private IP:port as a target
│  ALB waits for health check to pass before routing traffic
│
Task lifecycle:
  When task STOPS: ENI is deleted, IP released, ALB target deregistered
  Next task start: new ENI, new IP (not guaranteed to be the same)
```

### 7.3 Trunk ENI — How EC2 Handles Many Tasks with awsvpc

```
Problem on EC2 launch type:
  Each EC2 instance has a limit on attached ENIs
  t3.micro: max 2 ENIs → could only run 1 task (1 ENI for host, 1 for task)
  This would be very wasteful for EC2 + awsvpc

Solution: Trunk ENI (branch ENI branching)
  AWS attaches one trunk ENI to the EC2 instance
  Each task gets a branch ENI connected to the trunk
  Branch ENIs share the trunk's network path but are logically isolated
  Result: many tasks on one EC2 instance, each with its own private IP
  Branch ENI limits are much higher than regular ENI limits

For Fargate:
  Each task has its own dedicated micro-VM
  One ENI per task, no sharing needed
  No trunk/branch complexity
```

### 7.4 VPC Design for Production ECS

```
Production recommended layout:

  Public Subnets (2+ AZs)
  ├── Application Load Balancer (internet-facing)
  │   Accepts traffic from the internet: 0.0.0.0/0 on 80/443
  │   Security group: finedge-alb-sg
  │
  Private Subnets (2+ AZs)
  ├── ECS Tasks (Fargate or EC2)
  │   No public IP — not directly reachable from internet
  │   Security group: finedge-task-sg
  │   Inbound: port 3000 from finedge-alb-sg ONLY
  │   Outbound: HTTPS 443 (via NAT Gateway or VPC Endpoints)
  │
  │   For outbound without NAT Gateway (recommended for ECR/CloudWatch):
  │   VPC Interface Endpoints:
  │     com.amazonaws.us-east-1.ecr.api    → ECR image metadata
  │     com.amazonaws.us-east-1.ecr.dkr   → ECR image layers
  │     com.amazonaws.us-east-1.logs       → CloudWatch Logs
  │     com.amazonaws.us-east-1.secretsmanager → Secrets Manager
  │   VPC Gateway Endpoint:
  │     com.amazonaws.us-east-1.s3        → ECR layer storage (via S3)

Why private subnets for tasks?
  · Tasks not directly reachable from internet (only via ALB)
  · No public IP needed (VPC Endpoints or NAT Gateway for outbound)
  · Stronger security posture — tasks in private subnets cannot be
    directly accessed even if security group is misconfigured

Why two AZs minimum?
  · AZ failure resilience (AZ outages happen — design for them)
  · ECS service spreads tasks across AZs by default
  · ALB requires 2+ subnets in different AZs

Demo 04 uses public subnet + public IP (simplified for first task only):
  This is acceptable for learning and direct verification
  Never use this pattern for production workloads
```

---

## 8. High Availability Architecture

### 8.1 How ECS Achieves High Availability

```
ECS high availability operates at multiple layers:

Layer 1 — Control Plane HA (AWS-managed):
  ECS control plane runs across multiple AZs within a region
  You never see or manage this — it is AWS's responsibility
  Regional failover: ECS control plane is regional (one endpoint per region)
  Cross-region: you must deploy separate clusters per region (Demo 20)

Layer 2 — Task HA (your responsibility via services):
  desiredCount >= 2  → always have at least 2 tasks
  Tasks spread across 2+ AZs  → AZ failure loses only some tasks
  ALB health checks  → removes unhealthy tasks from rotation
  Circuit breaker    → stops bad deploys before they kill all tasks

Layer 3 — AZ Distribution (automatic with services):
  ECS service scheduler applies the spread placement strategy by default
  Tasks distributed across available AZs: AZ-a, AZ-b, AZ-c
  If AZ-a has an outage: tasks in AZ-b and AZ-c continue serving traffic
  ALB stops routing to the failed AZ automatically

Layer 4 — Self-Healing (ECS service scheduler):
  Task crashes → service scheduler detects (health check fails or task stops)
  Replacement task started immediately in any healthy AZ
  Time to replacement: typically 30–90 seconds
  Traffic impact: ALB routes to remaining healthy tasks during replacement
```

### 8.2 Multi-AZ Architecture Diagram

```
                          Internet
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────────┐
│  AWS Account (us-east-1)                                            │
│                                                                     │
│  Application Load Balancer (public subnets — spans all 3 AZs)      │
│  ┌──────────┐    ┌──────────┐    ┌──────────┐                      │
│  │  ALB     │    │  ALB     │    │  ALB     │                      │
│  │  node    │    │  node    │    │  node    │                      │
│  │  AZ-a    │    │  AZ-b    │    │  AZ-c    │                      │
│  └────┬─────┘    └────┬─────┘    └────┬─────┘                      │
│       │               │               │                            │
│  ┌────▼─────────────────────────────────────────────────────────┐  │
│  │  Private Subnets                                             │  │
│  │                                                              │  │
│  │  AZ-a                  AZ-b                  AZ-c           │  │
│  │  ┌────────────┐        ┌────────────┐        ┌────────────┐  │  │
│  │  │  Task 1    │        │  Task 2    │        │  Task 3    │  │  │
│  │  │  RUNNING   │        │  RUNNING   │        │  RUNNING   │  │  │
│  │  │  HEALTHY   │        │  HEALTHY   │        │  HEALTHY   │  │  │
│  │  │  10.0.1.10 │        │  10.0.2.11 │        │  10.0.3.12 │  │  │
│  │  └────────────┘        └────────────┘        └────────────┘  │  │
│  │                                                              │  │
│  │  AZ outage scenario: AZ-b becomes unavailable               │  │
│  │  ┌────────────┐        ┌────────────┐        ┌────────────┐  │  │
│  │  │  Task 1    │        │  Task 2    │        │  Task 3    │  │  │
│  │  │  RUNNING   │        │  STOPPED   │        │  RUNNING   │  │  │
│  │  │  HEALTHY ✅│        │  (AZ down) │        │  HEALTHY ✅│  │  │
│  │  └────────────┘        └────────────┘        └────────────┘  │  │
│  │                        ┌────────────┐                        │  │
│  │                        │  Task 4    │  ← ECS replaces        │  │
│  │                        │  PENDING   │    stopped task        │  │
│  │                        │  (AZ-c)    │    in healthy AZ       │  │
│  │                        └────────────┘                        │  │
│  └──────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘

ALB: removes AZ-b targets from rotation (health check fails)
ECS: detects Task 2 stopped, launches replacement in available AZ
Result: 2 of 3 tasks serving traffic during AZ outage — partial capacity
```

### 8.3 HA Configuration Best Practices

```
Minimum production configuration:
  desiredCount: 2  (never 1 — single point of failure)
  Subnets: 2+ AZs
  minimumHealthyPercent: 100  (never drop below desired count)
  maximumPercent: 200          (allow new tasks before stopping old)
  Circuit breaker: enabled, rollback: enabled

For truly critical services:
  desiredCount: 3+ (one per AZ)
  Health check grace period: appropriate for your startup time
  ALB healthy threshold: 2 (not 5 — faster traffic restoration)
  Connection draining: 30s (enough for in-flight requests to complete)

Tasks per AZ calculation:
  desiredCount=6, three AZs → 2 tasks per AZ
  If one AZ fails: 4 of 6 tasks remain → 67% capacity → service survives
  If two AZs fail: 2 of 6 tasks remain → 33% capacity → degraded but alive
```

---

## 9. Scaling Architecture

### 9.1 Three Layers of Scaling

```
Layer 1 — Task-level scaling (Application Auto Scaling):
  Scale the number of tasks in a service up or down
  Driven by: CPU/memory metrics, ALB request count, custom metrics
  Covered in detail in Demo 06

Layer 2 — Compute-level scaling (for EC2 launch type):
  Scale the number of EC2 instances in the cluster
  Driven by: ECS Managed Scaling (auto) or CloudWatch Alarms (manual)
  Covered in Demo 08

Layer 3 — No compute scaling for Fargate:
  Fargate has infinite capacity (from your perspective)
  Scaling tasks = AWS provisions more micro-VMs automatically
  You never scale "Fargate instances" — the compute scales with tasks
```

### 9.2 Application Auto Scaling for ECS Services

```
What it does:
  Monitors a metric (CPU, memory, ALB request count)
  Adjusts the service's desiredCount automatically
  ECS service scheduler then launches or stops tasks to match

Scaling policies:

Target Tracking (recommended for most workloads):
  "Keep average CPU at 70%"
  Auto Scaling adjusts task count to maintain the target
  Handles both scale-out (add tasks) and scale-in (remove tasks)
  Simple to configure — just set the target metric value

Step Scaling (for aggressive scale-out needs):
  Define steps: "if CPU > 80% add 2 tasks, if CPU > 95% add 5 tasks"
  Good for applications with known burst patterns
  More complex to tune than target tracking

Scheduled Scaling:
  "At 8 AM weekdays, set desiredCount to 10"
  "At 10 PM, set desiredCount to 2"
  For predictable traffic patterns (business hours, weekly peaks)

Scale-in protection:
  Individual tasks can be marked scale-in protected
  ECS will not terminate these tasks during scale-in
  Useful for tasks processing long-running jobs (protect until complete)

Cooldown periods:
  Scale-out cooldown: wait N seconds before scaling out again
  Scale-in cooldown: wait N seconds before scaling in again
  Prevents oscillation (rapid scale-out/in cycles)
  Typical: scale-out=30s (respond fast), scale-in=300s (be conservative)
```

### 9.3 Scaling Flow — What Happens When CPU Spikes

```
Normal state: 2 tasks, CPU 40%

t=0:    Traffic spike → CPU rises to 90%

t=30s:  Auto Scaling alarm triggers (evaluation period elapsed)
        Target tracking policy detects CPU > 70% target
        Calculates: need 3 tasks to bring CPU to 70%
        Updates service desiredCount: 2 → 3

t=30s:  ECS service scheduler detects desired=3, running=2
        Launches 1 new task:
          Provisions ENI
          Fargate provisions micro-VM
          Pulls image from ECR
          Starts container

t=60s:  New task enters RUNNING state
        Container health check passes
        ALB registers new task as healthy target
        Traffic distributed across 3 tasks
        CPU returns toward 70% target

t=5m:   Traffic normalises, CPU drops to 30%
        Scale-in cooldown period begins (300s default)

t=10m:  Auto Scaling decides: too many tasks, scale in
        Updates desiredCount: 3 → 2
        ECS selects task for termination (scale-in protection checked)
        Sends SIGTERM, waits for deregistration drain, stops task
        Back to 2 tasks, CPU ~40%
```

---

## 10. Task Lifecycle — Every State Explained

```
PROVISIONING
  Duration: seconds to ~30s
  What happens:
    ENI created and IP assigned (awsvpc)
    For Fargate: micro-VM allocated from capacity pool
    For EC2: instance selected via placement engine
  Billing: NOT billed yet (Fargate billing starts at RUNNING)
  Visible in: ECS console tasks list, aws ecs describe-tasks

PENDING
  Duration: seconds to ~2 minutes (depends on image size)
  What happens:
    Image pulled from ECR (executionRoleArn used to authenticate)
    Layers downloaded — first pull takes longest, subsequent pulls use cache
    Container runtime prepares to start the container
  Billing: NOT billed yet
  Common failure here: image pull errors (wrong tag, auth failure, network)

RUNNING
  Duration: as long as the task is healthy and needed
  What happens:
    Container process started
    Health check grace period begins
    After grace period: health checks evaluated
    If service: ALB registers this task after health check passes
    Container logs streaming to CloudWatch
  Billing: STARTS now — billed per vCPU-second and GB-second
  Common issues: health check failures, OOM (out of memory), application errors

DEPROVISIONING
  Duration: seconds to ~30s
  What happens:
    ALB deregisters the task (connection draining: waits for in-flight requests)
    SIGTERM sent to container process
    Container has stopTimeout seconds (default 30s) to exit cleanly
    After timeout: SIGKILL sent (forced termination)
    ENI deleted, IP released
  Billing: STOPS when task reaches STOPPED

STOPPED
  Duration: permanent (stopped tasks visible for 1 hour in console, then disappear)
  What happened: task exited normally or was stopped/failed
  stoppedReason field explains why: "Essential container exited" / "Stopped by user" / etc.
  Billing: NONE
  Log streams: still available in CloudWatch even after task disappears from ECS console
```

---

## 11. How ECS Components Interwork — Full Request Flow

This traces a complete request from developer laptop to running container,
through the ALB, and into CloudWatch logs.

```
Developer runs:
  aws ecs update-service --cluster finedge-cluster \
    --service finedge-ledger-api-svc \
    --task-definition finedge-ledger-api:2

Step 1: CLI → ECS Control Plane
  AWS CLI signs the API request (SigV4)
  Sends HTTPS POST to https://ecs.us-east-1.amazonaws.com
  ECS API validates IAM permissions:
    ecs:UpdateService on the service ARN
  ECS creates a new deployment object:
    deploymentId: ecs-svc/abc123
    taskDefinition: finedge-ledger-api:2
    status: IN_PROGRESS

Step 2: ECS Service Scheduler evaluates deployment
  Current state: 2 tasks running finedge-ledger-api:1
  Desired state:  2 tasks running finedge-ledger-api:2
  Rolling update: minimumHealthyPercent=100, maximumPercent=200
  Decision: start 2 new tasks (revision 2), keep old 2 running

Step 3: Task placement
  For Fargate:
    ECS control plane → Fargate capacity pool
    "Provision micro-VM with 256 CPU units, 512 MB memory"
    Fargate allocates micro-VM in specified subnet/AZ

  For EC2:
    ECS Placement Engine scans registered instances
    Finds instances with enough available CPU + memory
    Applies placement strategy (spread across AZs)
    Assigns task to selected instance
    ECS Agent on that instance receives task assignment

Step 4: Image pull
  ECS/Fargate calls STS to assume executionRoleArn
  Gets temporary ECR credentials
  Calls aws ecr get-login-password internally
  Pulls finedge/ledger-api:v1.0.1 from ECR
  Image layers cached: only changed layers re-downloaded

Step 5: Container start
  Container process starts: node server.js
  stdout: "ledger-api v1.0.1 listening on :3000"
  Log driver intercepts stdout → sends to CloudWatch:
    Log group: /ecs/finedge-ledger-api
    Log stream: ecs/ledger-api/<new-task-id>

Step 6: Health check evaluation
  ECS runs container health check: curl -f http://localhost:3000/health
  Returns 200 OK → container HEALTHY
  ALB health check: HTTP GET /health to task's private IP
  Returns 200 OK → target HEALTHY
  ALB registers new task as active target

Step 7: Old task deregistration
  ECS deregisters old tasks from ALB target group
  ALB waits: connection draining period (default 30s)
  In-flight requests complete, no new requests sent to old tasks
  ECS sends SIGTERM to old container
  Container exits → task moves to STOPPED

Step 8: Deployment complete
  2 new tasks RUNNING revision 2
  0 old tasks running revision 1
  Deployment status: COMPLETED
  Circuit breaker: deployment succeeded → saved as rollback target

Step 9: Inbound request flow (post-deploy)
  User → DNS → ALB → listener rule → target group
  ALB selects a task using round-robin (or least-outstanding-requests)
  Task private IP registered → ALB sends request to Task:3000
  Container handles request → response → ALB → user
  Access log: ALB writes to S3 (if configured)
  Application log: container writes to stdout → CloudWatch
```

---

## 12. ECS vs Kubernetes — Architecture Comparison

```
┌────────────────────────┬──────────────────────┬──────────────────────┐
│  Concept               │  Kubernetes          │  ECS                 │
├────────────────────────┼──────────────────────┼──────────────────────┤
│  Orchestrator          │  Kubernetes          │  ECS                 │
│  Control plane         │  API server, etcd,   │  ECS API, Scheduler, │
│                        │  scheduler, controller│  Placement Engine    │
│                        │  manager             │                      │
│  Compute               │  Nodes (EC2/managed) │  Fargate / EC2 / MI  │
│  Serverless compute    │  Fargate (EKS only)  │  Fargate             │
│  Work unit             │  Pod                 │  Task                │
│  Blueprint             │  Pod spec (YAML)     │  Task definition(JSON)│
│  Long-running group    │  Deployment          │  Service             │
│  One-per-node daemon   │  DaemonSet           │  DAEMON service type │
│  Namespace             │  Namespace           │  Cluster             │
│  Service account       │  ServiceAccount+IRSA │  Task role           │
│  Node agent            │  kubelet             │  ECS Agent           │
│  Ingress               │  Ingress + controller│  ALB + listener      │
│  Service mesh          │  Istio/Linkerd       │  ECS Service Connect │
│  Persistent volume     │  PVC + StorageClass  │  EFS volume mount    │
│  Horizontal scaling    │  HPA                 │  App Auto Scaling    │
│  Rolling update        │  maxSurge/Unavailable│  min%/max%           │
│  Rollback              │  kubectl rollout undo│  Circuit breaker     │
│  Shell into container  │  kubectl exec        │  ECS Exec            │
│  Logs                  │  kubectl logs        │  CloudWatch Logs     │
├────────────────────────┼──────────────────────┼──────────────────────┤
│  Configuration         │  YAML files          │  JSON + Console      │
│  Learning curve        │  Steep               │  Moderate            │
│  AWS integration       │  Via add-ons/IRSA    │  Native              │
│  Multi-cloud           │  ✅ runs anywhere    │  AWS only            │
│  Ecosystem             │  Vast (CNCF)         │  AWS-focused         │
│  Control plane cost    │  $0.10/hr (EKS)      │  Free                │
└────────────────────────┴──────────────────────┴──────────────────────┘

When to choose ECS over EKS (or Kubernetes):
  · AWS-only deployment — no multi-cloud requirement
  · Smaller team — less Kubernetes operational expertise needed
  · Faster time to first deployment — ECS is simpler to get started
  · Cost sensitive — no $72/month control plane cost per cluster
  · Strong preference for AWS-native tooling (IAM, CloudWatch, ALB)

When to choose EKS (Kubernetes) over ECS:
  · Multi-cloud or hybrid cloud requirement
  · Existing Kubernetes expertise and tooling in the team
  · Need for Kubernetes-specific ecosystem (Helm, Argo CD, Kustomize)
  · Portability is a hard requirement
  · Complex workloads needing custom schedulers or operators
```

---

## 13. Cost Architecture — Where Every Dollar Goes

### 13.1 ECS Cost Components

```
ECS Control Plane:
  FREE — no charge for ECS API, scheduler, or control plane

Fargate Compute (per task, billed per second):
  vCPU:   $0.04048  per vCPU per hour  (~$0.00001124 per vCPU per second)
  Memory: $0.004445 per GB per hour    (~$0.00000123 per GB per second)

  Example: 1 task × 0.25 vCPU × 0.5 GB running 1 hour:
    vCPU:   0.25 × $0.04048 = $0.01012
    Memory: 0.5  × $0.004445 = $0.002223
    Total:  ~$0.012/hour = ~$0.29/day = ~$8.76/month

Fargate Spot (same compute, up to 70% discount):
  vCPU:   ~$0.01235  per vCPU per hour  (varies by availability)
  Memory: ~$0.00136  per GB per hour
  Same example: ~$0.004/hour = ~$0.10/day = ~$2.94/month (66% savings)

EC2 Launch Type:
  EC2 instance cost: per-hour based on instance type
  ECS Agent: free (open source, no additional charge)
  Billed for instance even when no tasks are running

ECS Managed Instances (Sept 2025):
  EC2 instance cost: per-second (AWS selects instance type)
  No instance cost when no tasks (AWS terminates idle managed instances)
  Similar to Fargate billing model but at EC2 instance prices
```

### 13.2 Data Transfer Costs

```
ECR image pulls from ECS tasks:
  Same region, same AZ:    FREE
  Same region, diff AZ:    $0.01/GB
  → Always use ECR in same region as your ECS cluster

ALB data transfer:
  ALB → ECS tasks (inbound to tasks): FREE
  Internet → ALB → ECS → Internet: $0.008/GB (LCU processing)
  ALB fixed cost: ~$0.016/hour (~$11.52/month) regardless of traffic

NAT Gateway (if tasks in private subnets without VPC Endpoints):
  $0.045/hour per NAT Gateway (~$32.40/month) + $0.045/GB processed
  For high-image-pull volume: VPC Endpoints are cheaper than NAT Gateway

VPC Interface Endpoints (alternative to NAT Gateway for AWS services):
  $0.01/hour per endpoint per AZ + $0.01/GB processed
  For ECR + CloudWatch + Secrets Manager: ~3 endpoints × 2 AZs = ~$43/month
  Break-even vs NAT Gateway: ~1.4 GB/hour of AWS-service traffic
```

### 13.3 Cost Optimisation Levers

```
1. Use Fargate Spot for non-critical workloads
   Savings: up to 70%
   Risk: 2-minute interruption notice (SIGTERM)
   Strategy: base=2 On-Demand, scale-out on Spot

2. Right-size CPU and memory
   Over-provisioned tasks waste money
   Use Container Insights actual metrics to identify unused headroom
   Start with minimum viable, increase based on observed usage

3. Scale to zero for non-production
   desiredCount=0 stops all tasks (no Fargate charges)
   Cluster and service config retained for quick restart
   Schedule: scale to 0 at 7 PM, scale to 2 at 8 AM for dev environments

4. Use Compute Savings Plans for predictable workloads
   Commit to $ amount of compute per hour for 1 or 3 years
   Savings: up to 37% on Fargate On-Demand

5. Avoid NAT Gateway for AWS-service traffic
   ECR, CloudWatch, Secrets Manager traffic through NAT Gateway adds up
   VPC Endpoints eliminate this cost for AWS-service traffic

6. Delete ALBs and ECS resources when not in use
   ALB: ~$0.016/hour fixed charge even with 0 traffic = $11.52/month
   Always clean up demo and unused dev ALBs
```

---

## 14. Lessons Learned

### ECS Is the Orchestrator — Fargate Is One Compute Option

The most common misconception: "ECS vs Fargate — which should I use?"
They are not alternatives. ECS is always the orchestrator. Fargate is one
of three compute options (Fargate, EC2, Managed Instances) that ECS uses.
The choice is always: "ECS with which compute option?"

### The ECS Control Plane Is Always AWS-Managed — You Pay Nothing for It

Unlike EKS ($0.10/hour = $72/month), ECS has no control plane charge.
The scheduler, placement engine, and service scheduler are all free.
You pay only for the data plane (tasks running on Fargate or EC2).

### The ECS Agent Is Only for EC2 Launch Type

The ECS Agent runs on EC2 instances. It does not exist as a visible
component on Fargate. When debugging Fargate issues, do not look for
Agent logs — they do not exist. Fargate's equivalent is built-in and
managed by AWS as part of the platform version.

### awsvpc Means Each Task Is a VPC Citizen

Tasks with awsvpc have their own ENI, own IP, own security group.
This is not a "container network" abstraction — it is the same VPC
networking model as EC2 instances. Security groups, VPC Flow Logs,
PrivateLink, and VPC routing rules all work the same way for tasks
as they do for EC2 instances.

### AZ Distribution Is Automatic but Only Works If You Span Multiple AZs

The ECS service scheduler automatically spreads tasks across AZs —
but only across the subnets you provide. If you specify only one subnet
(one AZ), all tasks land in that AZ. Always provide subnets in at
least 2 AZs (3 for production) to get real high availability.

### Task Replacement Is Fast — Recovery Is Not Always Zero-Downtime

When a task fails with desiredCount=1: there is always a brief outage
while the replacement starts (~30–90 seconds). With desiredCount>=2 and
multi-AZ: replacement of one task is zero-downtime for end users.
The minimum viable production configuration is desiredCount=2.

### Billing Starts at RUNNING — Not PROVISIONING or PENDING

PROVISIONING and PENDING states are free. Billing starts the moment
a task enters RUNNING and stops the moment it enters STOPPED. This
means even a task that fails immediately after starting (health check
failure → stopped in 30s) is billed for those 30 seconds. Stop tasks
cleanly and immediately when not needed.

### Connection Draining Is the Secret to Zero-Downtime Deploys

When ECS deregisters a task from the ALB during a rolling deploy, the
ALB does not immediately stop sending traffic — it waits for in-flight
requests to complete (connection draining, default 30s). Without this,
active requests would fail mid-flight during deploys. This is why rolling
deploys with `minimumHealthyPercent=100` achieve true zero downtime.

### Scale-In Protection Prevents Losing Long-Running Work

For tasks processing jobs that take minutes (data pipeline, batch jobs),
Application Auto Scaling will terminate them during scale-in mid-job.
Enable scale-in protection on those tasks. ECS will skip them during
scale-in, allowing them to finish before being eligible for termination.

## What's Next

**Demo 04: ECS Fargate — First Task**

Take the `finedge/ledger-api:v1.0.0` image pushed to ECR in this demo and
run it as a live ECS Fargate task. We will create the ECS cluster, VPC
networking (subnets, security groups), IAM task execution role, CloudWatch
log group, and task definition — then verify the running task serves traffic.
The repository URI from this demo is used directly in the task definition.
