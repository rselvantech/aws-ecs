# Demo 05: ECS Service + ALB — Stable Endpoint, Health Checks & Rolling Deploy

## Overview

In Demo 04 we ran a standalone Fargate task and connected to it via its public
IP. That approach has two critical production problems: the IP changes every
time the task restarts, and if the task crashes, it stays crashed. In this demo
we fix both with two additions — an ECS Service and an Application Load Balancer.

**Real-world scenario:**
The FinEdge platform team has validated the `ledger-api` container runs correctly
on Fargate. Now the team needs to make it production-grade before any other
service depends on it. Production means: a stable DNS name that never changes,
automatic task replacement when one crashes, zero-downtime deploys when a new
image is released, and proper health-checked traffic routing. This demo builds
exactly that pattern — the foundation of every production ECS deployment.

**What this demo covers:**

- What an ECS Service is and how it differs from a standalone task
- Why an ALB is needed and how it maps to tools you already know
- Network architecture — public ALB, private tasks, VPC design
- Target groups — what they are, why `ip` type is required for Fargate
- ALB security group vs task security group — the two-layer rule
- Health check layers — container check, ALB check, ECS grace period
- Rolling deployment — minimumHealthyPercent, maximumPercent explained
- Deployment circuit breaker — automatic rollback on bad deploys
- How to trigger a rolling deploy by updating the task definition
- Simulating a bad deploy and watching circuit breaker roll back
- Service deployment history — new service revisions and deployments API

---

## ECS Service + ALB in the Ecosystem — Mapping to What You Know

```
┌─────────────────────────────┬────────────────────────────────────────────┐
│  Kubernetes                 │  AWS ECS Equivalent                        │
├─────────────────────────────┼────────────────────────────────────────────┤
│  Deployment                 │  ECS Service                               │
│  · manages N pod replicas   │  · manages N task replicas                 │
│  · replaces failed pods     │  · replaces failed tasks                   │
│  · rolling updates          │  · rolling updates                         │
│  · desired state            │  · desired count                           │
├─────────────────────────────┼────────────────────────────────────────────┤
│  Service (ClusterIP)        │  ECS Service (internal)                    │
│  · stable virtual IP        │  · ECS Service Connect or Cloud Map        │
│  · kube-proxy routing       │  · covered in Demo 09                      │
├─────────────────────────────┼────────────────────────────────────────────┤
│  Ingress + Ingress Controller│  ALB + Listener + Target Group            │
│  · routes external traffic  │  · ALB listener routes to target group     │
│  · path/host based routing  │  · path-based rules on listener            │
│  · TLS termination          │  · TLS termination at ALB                  │
├─────────────────────────────┼────────────────────────────────────────────┤
│  Readiness probe            │  ALB target group health check             │
│  · traffic only when ready  │  · ALB routes only to healthy tasks        │
├─────────────────────────────┼────────────────────────────────────────────┤
│  Liveness probe             │  Container health check (task definition)  │
│  · restart if unhealthy     │  · ECS restarts container via restartPolicy│
├─────────────────────────────┼────────────────────────────────────────────┤
│  maxSurge / maxUnavailable  │  maximumPercent / minimumHealthyPercent    │
│  · rolling update controls  │  · rolling deploy controls                 │
├─────────────────────────────┼────────────────────────────────────────────┤
│  kubectl rollout undo       │  ECS circuit breaker with rollback: true   │
│  · manual rollback          │  · automatic rollback on failure           │
└─────────────────────────────┴────────────────────────────────────────────┘
```

---

## ECS Service Deep Dive

### What a Service Does That a Standalone Task Cannot

```
Standalone task (Demo 04):
  · Runs exactly once
  · If it crashes → stays stopped, nothing restarts it
  · No stable address — IP changes on restart
  · No ALB integration
  · No rolling deploy capability

ECS Service:
  · Maintains a desired count of running tasks at all times
  · Task crashes → service scheduler immediately launches a replacement
  · Registers tasks with ALB target group automatically on start
  · Deregisters tasks from ALB gracefully before stopping (drain)
  · Rolling deploy: starts new tasks before stopping old ones
  · Circuit breaker: stops bad deploys and rolls back automatically
```

### How a Rolling Deployment Works — Step by Step

```
Initial state: service with desiredCount=2, running v1.0.0
  Task A (v1.0.0)  RUNNING  → in ALB target group → serving traffic
  Task B (v1.0.0)  RUNNING  → in ALB target group → serving traffic

Trigger: update service to use finedge-ledger-api:2 (new task definition)

minimumHealthyPercent=100, maximumPercent=200 (defaults):
  Meaning: always keep 100% of desired tasks running
           allow up to 200% total tasks during deploy

Step 1: Start new tasks (old ones still running)
  Task A (v1.0.0)  RUNNING  → still serving traffic
  Task B (v1.0.0)  RUNNING  → still serving traffic
  Task C (v1.0.1)  PENDING  → starting, NOT yet in target group
  Task D (v1.0.1)  PENDING  → starting, NOT yet in target group

Step 2: New tasks become healthy, ALB registers them
  Task A (v1.0.0)  RUNNING  → still serving traffic
  Task B (v1.0.0)  RUNNING  → still serving traffic
  Task C (v1.0.1)  RUNNING  → ALB registers → serving traffic
  Task D (v1.0.1)  RUNNING  → ALB registers → serving traffic
  (total: 4 tasks = 200% of desired 2)

Step 3: ALB drains old tasks (waits for in-flight requests to complete)
  Task A (v1.0.0)  DRAINING → ALB stops sending NEW requests
  Task B (v1.0.0)  DRAINING → ALB stops sending NEW requests
  Task C (v1.0.1)  RUNNING  → serving all traffic
  Task D (v1.0.1)  RUNNING  → serving all traffic

Step 4: Old tasks stopped
  Task C (v1.0.1)  RUNNING  → serving traffic ✅
  Task D (v1.0.1)  RUNNING  → serving traffic ✅

Zero downtime achieved: traffic flowed continuously throughout
```

### minimumHealthyPercent and maximumPercent — The Deployment Knobs

```
minimumHealthyPercent (default: 100 for Fargate):
  Lower bound: minimum tasks that must be RUNNING during deploy
  100% = never drop below desiredCount → zero-downtime deploy
  50%  = can stop half before starting new → saves cost, has brief risk
  0%   = stop everything then start new → maximum risk, minimum cost

maximumPercent (default: 200):
  Upper bound: maximum tasks allowed (as % of desired) during deploy
  200% = can run 2x desiredCount → starts all new before stopping old
  150% = partial overlap → slower but less capacity needed
  100% = must stop one before starting one → risky, can cause downtime

Recommended production settings:
  desiredCount >= 2, minimumHealthyPercent=100, maximumPercent=200
  → always maintain full capacity, full overlap rolling deploy
```

### Deployment Circuit Breaker — Automatic Rollback

```
Without circuit breaker (old behaviour):
  Bad deploy pushed → tasks keep crashing → ECS keeps retrying forever
  Service stuck in half-deployed state for hours
  Engineer paged at 3 AM to manually stop and revert

With circuit breaker (always enable in production):
  Bad deploy pushed → tasks start failing
  ECS tracks failure count
  Threshold reached (min(10, 2 × desiredCount) for count < 10):
    desiredCount=2 → threshold=4 task failures
    desiredCount=4 → threshold=8 task failures
  → Deployment status → FAILED
  → With rollback=true: automatically reverts to last COMPLETED deployment
  → Service recovers without manual intervention

Circuit breaker does NOT help with:
  Tasks that start but serve wrong responses (bad code, not a crash)
  Use CloudWatch alarm-based rollback for metric-driven rollback (Demo 06)
```

---

## Architecture

```
                        Internet
                            │
                            │  HTTP :80
                            ▼
┌──────────────────────────────────────────────────────────────────────┐
│  AWS Account (us-east-1)                                             │
│                                                                      │
│  ┌─────────── Public Subnets (us-east-1a, us-east-1b) ───────────┐  │
│  │                                                                │  │
│  │  ┌─────────────── Application Load Balancer ───────────────┐  │  │
│  │  │  finedge-alb                                            │  │  │
│  │  │  DNS: finedge-alb-12345.us-east-1.elb.amazonaws.com    │  │  │
│  │  │  Listener: HTTP :80                                     │  │  │
│  │  │    └── Default action → forward → finedge-tg           │  │  │
│  │  └───────────────────────────┬─────────────────────────────┘  │  │
│  │                              │                                 │  │
│  │  Security group: finedge-alb-sg                                │  │
│  │  Inbound:  HTTP 80 from 0.0.0.0/0                             │  │
│  │  Outbound: TCP 3000 to finedge-task-sg                        │  │
│  └──────────────────────────────│────────────────────────────────┘  │
│                                 │                                    │
│  ┌─────────── Private Subnets (us-east-1a, us-east-1b) ──────────┐  │
│  │                              │  HTTP :3000                     │  │
│  │                              ▼                                  │  │
│  │  ┌──────── ECS Service: finedge-ledger-api ───────────────┐   │  │
│  │  │  desiredCount: 2  |  Fargate  |  LATEST               │   │  │
│  │  │  Circuit breaker: enabled, rollback: true              │   │  │
│  │  │                                                        │   │  │
│  │  │  ┌────────────────────┐  ┌────────────────────────┐   │   │  │
│  │  │  │  Task (v1.0.0)     │  │  Task (v1.0.0)         │   │   │  │
│  │  │  │  IP: 10.0.2.45     │  │  IP: 10.0.3.12         │   │   │  │
│  │  │  │  Port: 3000        │  │  Port: 3000            │   │   │  │
│  │  │  │  Health: HEALTHY   │  │  Health: HEALTHY       │   │   │  │
│  │  │  └────────────────────┘  └────────────────────────┘   │   │  │
│  │  └───────────────────────────────────────────────────────┘   │  │
│  │                                                               │  │
│  │  Security group: finedge-task-sg                               │  │
│  │  Inbound:  TCP 3000 from finedge-alb-sg ONLY                  │  │
│  │  Outbound: HTTPS 443 (ECR pull + CloudWatch logs)             │  │
│  └───────────────────────────────────────────────────────────────┘  │
│                                                                      │
│  ┌──── ALB Target Group: finedge-tg ────────────────────────────┐   │
│  │  Type: ip  (required for awsvpc / Fargate)                   │   │
│  │  Protocol: HTTP  Port: 3000                                  │   │
│  │  Health check: GET /health → 200 OK                          │   │
│  │  Registered targets: auto-managed by ECS service             │   │
│  └──────────────────────────────────────────────────────────────┘   │
│                                                                      │
│  ┌──── CloudWatch Logs: /ecs/finedge-ledger-api ────────────────┐   │
│  │  (from Demo 04 — unchanged)                                  │   │
│  └──────────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Three Health Check Layers — How They Work Together

This is one of the most misunderstood topics in ECS. Three independent systems
each check your container's health for different reasons:

```
┌────────────────────────────────────────────────────────────────────────┐
│  LAYER 1: Container Health Check (task definition)                     │
│                                                                        │
│  Who runs it:  ECS agent / Fargate infrastructure                      │
│  What it does: Runs CMD-SHELL inside the container                     │
│  On failure:   restartPolicy restarts the container (not the task)     │
│  Purpose:      Container liveness — is the process alive?              │
│                                                                        │
│  Config: "healthCheck": { "command": ["CMD-SHELL", "curl /health"] }   │
│  In demo: interval=30s, timeout=5s, retries=3, startPeriod=10s         │
│                                                                        │
│  Kubernetes equivalent: livenessProbe                                  │
└────────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────────┐
│  LAYER 2: ALB Target Group Health Check                                │
│                                                                        │
│  Who runs it:  ALB load balancer nodes (external HTTP request)         │
│  What it does: HTTP GET /health to the task's port 3000                │
│  On failure:   ALB stops routing traffic to this task                  │
│  Purpose:      Traffic readiness — should this task receive requests?  │
│                                                                        │
│  Config: target group health check settings (this demo)                │
│  In demo: path=/health, interval=30s, threshold=2 healthy checks       │
│                                                                        │
│  Kubernetes equivalent: readinessProbe                                 │
└────────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────────┐
│  LAYER 3: ECS Health Check Grace Period                                │
│                                                                        │
│  Who runs it:  ECS service scheduler                                   │
│  What it does: Ignores ALB health check failures for N seconds         │
│                after a task enters RUNNING state                       │
│  On expiry:    ECS starts respecting ALB health results                │
│  Purpose:      Give slow-starting apps time to warm up before          │
│                being killed for failing the ALB health check           │
│                                                                        │
│  Config: healthCheckGracePeriodSeconds in service definition           │
│  In demo: 30 seconds (Node.js starts in ~1-2s, so 30 is generous)     │
│  For Java/Spring: set to 120–180s (JVM startup is slow)               │
│                                                                        │
│  Kubernetes equivalent: initialDelaySeconds in readinessProbe          │
└────────────────────────────────────────────────────────────────────────┘

Layer interaction during a new task startup:
  t=0s    Task enters RUNNING state
  t=0-30s ECS grace period: ALB failures IGNORED (task starting up)
  t=10s   Container health check starts (startPeriod=10s)
  t=30s   ALB health check starts evaluating (grace period ends)
  t=60s   After 2 consecutive healthy ALB checks: traffic routed to task
  t=60s+  All three layers actively monitoring
```

---

## Prerequisites

### Required from Previous Demos

```
□ Demo 02 complete: finedge/ledger-api:v1.0.0 in ECR
□ Demo 04 complete: ecsTaskExecutionRole created
□ Demo 04 complete: /ecs/finedge-ledger-api log group exists
□ Demo 04 complete: ECS cluster finedge-cluster exists
□ Demo 04 complete: task definition finedge-ledger-api:1 registered
```

### Before You Start — Checklist

```
□ AWS CLI configured: region us-east-1
□ Know your default VPC ID (from Demo 04)
□ Know at least 2 public subnets (for ALB — must span 2 AZs)
□ Know at least 2 private subnets (for tasks — best practice)
□ Default VPC has public subnets with route to Internet Gateway
```

### Verify Prerequisites

```bash
export AWS_REGION="us-east-1"
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
export CLUSTER_NAME="finedge-cluster"
export TASK_FAMILY="finedge-ledger-api"
export LOG_GROUP="/ecs/finedge-ledger-api"

# Verify cluster exists
aws ecs describe-clusters --clusters "$CLUSTER_NAME" \
  --query 'clusters[0].status' --output text
# Expected: ACTIVE

# Verify task definition exists
aws ecs describe-task-definition --task-definition "${TASK_FAMILY}:1" \
  --query 'taskDefinition.status' --output text
# Expected: ACTIVE

# Verify ECR image exists
aws ecr describe-images --repository-name "finedge/ledger-api" \
  --image-ids imageTag=v1.0.0 \
  --query 'imageDetails[0].imageTags[0]' --output text
# Expected: v1.0.0
```

---

## Lab Objectives

By the end of this demo, you will be able to:

1. ✅ Explain what an ECS Service does versus a standalone task
2. ✅ Create an ALB with listener and target group using `ip` target type
3. ✅ Configure the two-layer security group rule (ALB SG → task SG)
4. ✅ Create an ECS Service with rolling deploy and circuit breaker
5. ✅ Verify traffic reaches the service through the ALB DNS name
6. ✅ Trigger a rolling deploy by pushing a new task definition revision
7. ✅ Watch the circuit breaker detect and roll back a bad deploy
8. ✅ Read service deployment history via the ECS console
9. ✅ Clean up all resources completely

---

## Directory Structure

```
aws-ecs/
└── 03-ecs-service-alb/
    ├── README.md                              ← this file
    └── src/
        └── task-definitions/
            └── finedge-ledger-api-v2.json    ← task def revision for rolling deploy
```

---

## Step 1: Get VPC and Subnet IDs

You need public subnets for the ALB (must span 2 AZs) and private subnets
for the tasks.

> **Note on the default VPC:** The default VPC only has public subnets.
> For this demo we use public subnets for both ALB and tasks — acceptable
> because the task security group will restrict access to the ALB only.
> In production always use private subnets for tasks.

**Navigate to:** VPC → **Subnets**

Note the Subnet IDs and their Availability Zones for the default VPC.
You need at least 2 subnets in different AZs.

**Via CLI:**

```bash
# Get all default VPC public subnets
aws ec2 describe-subnets \
  --filters "Name=default-for-az,Values=true" \
  --query 'Subnets[*].{ID:SubnetId,AZ:AvailabilityZone,CIDR:CidrBlock}' \
  --output table
```

**Expected output:**
```
-----------------------------------------------
|              DescribeSubnets                |
+-------------------------------+-----+-------+
|  AZ          | CIDR          | ID  |       |
+-------------------------------+-----+-------+
| us-east-1a   | 172.31.0.0/20 | subnet-0abc |
| us-east-1b   | 172.31.16.0/20| subnet-0def |
| us-east-1c   | 172.31.32.0/20| subnet-0ghi |
+-------------------------------+-----+-------+
```

Set variables for two subnets (different AZs — required for ALB):

```bash
export SUBNET_1="subnet-0abc123"   # us-east-1a — replace with your value
export SUBNET_2="subnet-0def456"   # us-east-1b — replace with your value

export VPC_ID=$(aws ec2 describe-vpcs \
  --filters "Name=is-default,Values=true" \
  --query 'Vpcs[0].VpcId' --output text)
echo "VPC: $VPC_ID"
```

---

## Step 2: Create Security Groups

In ECS with ALB, two security groups work together:
- `finedge-alb-sg` — on the ALB: accepts internet traffic on port 80
- `finedge-task-sg` — on the tasks: accepts traffic only from the ALB SG

This is the two-layer security model. Tasks are never directly reachable
from the internet — only through the ALB.

```
Internet → finedge-alb-sg (port 80 open) → ALB
ALB → finedge-task-sg (port 3000 only from ALB SG) → Tasks
```

### 2a — Create the ALB Security Group

**Navigate to:** EC2 → Security Groups → **Create security group**

| Field | Value | Why |
|---|---|---|
| Security group name | `finedge-alb-sg` | Identifies this as the ALB SG |
| Description | `ALB security group for FinEdge` | |
| VPC | Default VPC | Must match ALB and tasks |

**Inbound rules:**

| Type | Protocol | Port | Source | Why |
|---|---|---|---|---|
| HTTP | TCP | 80 | 0.0.0.0/0 | Accept HTTP from internet |

**Outbound rules (default — do not change):**
All traffic → 0.0.0.0/0

Click **Create security group**. Note the SG ID.

### 2b — Create the Task Security Group

**Navigate to:** EC2 → Security Groups → **Create security group**

| Field | Value | Why |
|---|---|---|
| Security group name | `finedge-task-sg` | Identifies this as the task SG |
| Description | `Task security group for FinEdge Fargate tasks` | |
| VPC | Default VPC | Must match |

**Inbound rules — click Add rule:**

| Type | Protocol | Port | Source | Why |
|---|---|---|---|---|
| Custom TCP | TCP | 3000 | **Custom → select `finedge-alb-sg`** | Only the ALB can reach port 3000 |

> **How to set source to a security group:**
> In the Source column, select **Custom** from the dropdown, then start
> typing `finedge-alb-sg` in the search box. Select it from the results.
> This creates a dynamic rule: any resource with `finedge-alb-sg` attached
> can reach port 3000. If the ALB is replaced, the rule still works.

**Outbound rules (default — do not change):**
All traffic → 0.0.0.0/0 (covers HTTPS 443 for ECR pull and CloudWatch)

Click **Create security group**. Note the SG ID.

**Via CLI (get both SG IDs after creation):**
```bash
export ALB_SG=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=finedge-alb-sg" \
  --query 'SecurityGroups[0].GroupId' --output text)

export TASK_SG=$(aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=finedge-task-sg" \
  --query 'SecurityGroups[0].GroupId' --output text)

echo "ALB SG:  $ALB_SG"
echo "Task SG: $TASK_SG"
```

---

## Step 3: Create the Target Group

The target group sits between the ALB and the ECS tasks. The ALB forwards
requests to the target group; the ECS service registers and deregisters tasks
automatically.

### 3a — Why `ip` Target Type Is Required for Fargate

```
Two target types exist for ALB:
  instance  → registers by EC2 instance ID + port
              works for EC2 launch type (host port mapping)
              does NOT work for Fargate

  ip        → registers by private IP address + port
              required for awsvpc network mode (Fargate)
              each Fargate task has its own ENI + IP
              ECS registers the task's private ENI IP directly

  If you use instance type with Fargate:
    The ALB tries to find the EC2 instance behind the task → fails
    ECS cannot register the target → tasks never receive traffic
    Service health checks fail → tasks keep cycling
```

### 3b — Create the Target Group via Console

**Navigate to:** EC2 → Load Balancing → **Target Groups** →
**Create target group**

**Step 1 — Basic configuration:**

| Field | Value | Why |
|---|---|---|
| Target type | **IP addresses** | Required for Fargate / awsvpc |
| Target group name | `finedge-tg` | |
| Protocol | **HTTP** | Our app speaks plain HTTP |
| Port | `3000` | Our app's container port |
| IP address type | IPv4 | Standard |
| VPC | Default VPC | Must match subnets and tasks |
| Protocol version | HTTP1 | Node.js Express uses HTTP/1.1 |

**Step 2 — Health checks:**

| Field | Value | Why |
|---|---|---|
| Health check protocol | **HTTP** | |
| Health check path | `/health` | Our app's health endpoint |
| Advanced health check settings — expand: | | |
| Port | Traffic port (3000) | Same port as the app |
| Healthy threshold | `2` | 2 consecutive successes = healthy |
| Unhealthy threshold | `3` | 3 consecutive failures = unhealthy |
| Timeout | `5` seconds | App must respond within 5s |
| Interval | `30` seconds | Check every 30 seconds |
| Success codes | `200` | Only HTTP 200 counts as healthy |

> **Why healthy threshold = 2?**
> Default is 5 — meaning a new task waits for 5 successful health checks
> (5 × 30s = 150 seconds) before receiving any traffic. With threshold=2,
> a new task receives traffic after 60 seconds (2 × 30s). Faster rollouts,
> same safety. Do not go below 2 — one success could be a lucky response.

Click **Next** → do NOT register any targets manually → click
**Create target group**.

> **Important:** Never manually register targets in a target group managed
> by ECS. ECS registers and deregisters task IPs automatically. Manual
> registration causes conflicts during deployments.

**Via CLI (get TG ARN after creation):**
```bash
export TG_ARN=$(aws elbv2 describe-target-groups \
  --names "finedge-tg" \
  --query 'TargetGroups[0].TargetGroupArn' --output text)
echo "Target Group ARN: $TG_ARN"
```

---

## Step 4: Create the Application Load Balancer

The ALB is the stable entry point. Its DNS name never changes — tasks can
restart, redeploy, and scale without affecting the DNS name clients use.

### 4a — Why an ALB and Not an NLB or Classic LB

```
Classic Load Balancer: legacy, do not use for new workloads
Network Load Balancer (NLB):
  · TCP/UDP load balancing (Layer 4)
  · no HTTP-aware features (no path routing, no host header routing)
  · no HTTP health checks
  · use for non-HTTP protocols (gRPC, raw TCP, UDP)

Application Load Balancer (ALB):
  · HTTP/HTTPS load balancing (Layer 7)
  · path-based routing: /api/* → service A, /auth/* → service B
  · host-based routing: api.finedge.com → service A
  · HTTP health checks
  · WebSockets, HTTP/2 support
  · WAF integration
  · use for all HTTP/HTTPS workloads — the standard for ECS services
```

### 4b — Create the ALB via Console

**Navigate to:** EC2 → Load Balancing → **Load Balancers** →
**Create load balancer** → click **Create** under **Application Load Balancer**

**Basic configuration:**

| Field | Value | Why |
|---|---|---|
| Load balancer name | `finedge-alb` | |
| Scheme | **Internet-facing** | Accepts traffic from the public internet |
| IP address type | IPv4 | Standard |

> **Internet-facing vs internal:**
> Internet-facing: ALB has a public IP, accessible from the internet.
> Internal: ALB has only a private IP, accessible only within the VPC.
> For a public API: internet-facing. For an internal microservice: internal.

**Network mapping:**

| Field | Value | Why |
|---|---|---|
| VPC | Default VPC | Must match target group and tasks |
| Availability Zones | ✅ us-east-1a → `SUBNET_1` | ALB needs 2+ AZs for HA |
|                     | ✅ us-east-1b → `SUBNET_2` | Select the public subnets |

> **Why must the ALB span 2 Availability Zones?**
> An ALB is inherently multi-AZ. If it only had one AZ and that AZ had
> a failure, the ALB would be unreachable. With 2+ AZs, traffic fails
> over to healthy AZ nodes automatically. AWS requires at least 2 AZs
> for ALB creation.

**Security groups:**

Remove the default SG. Select only `finedge-alb-sg`.

**Listeners and routing:**

| Field | Value | Why |
|---|---|---|
| Protocol | HTTP | Plain HTTP for this demo |
| Port | 80 | Standard HTTP port |
| Default action | Forward to `finedge-tg` | Route all traffic to our target group |

Click **Create load balancer**.

After creation, note the **DNS name** from the ALB detail page:
```
DNS name: finedge-alb-1234567890.us-east-1.elb.amazonaws.com
```

**Via CLI (get ALB DNS name):**
```bash
export ALB_DNS=$(aws elbv2 describe-load-balancers \
  --names "finedge-alb" \
  --query 'LoadBalancers[0].DNSName' --output text)
echo "ALB DNS: $ALB_DNS"
```

---

## Step 5: Create the ECS Service

The ECS Service wraps the task definition and maintains the desired number
of running tasks, integrates with the ALB target group, and manages deploys.

### 5a — Open Create Service

**Navigate to:** ECS → Clusters → `finedge-cluster` → **Services** tab →
**Create** (orange button)

### 5b — Environment Section

| Field | Value | Why |
|---|---|---|
| Compute options | **Launch type** | Simple for this demo |
| Launch type | **FARGATE** | Serverless |
| Platform version | **LATEST** | Always use LATEST |

### 5c — Deployment Configuration Section

| Field | Value | Why |
|---|---|---|
| Application type | **Service** | Managed service, not a one-off task |
| Task definition Family | `finedge-ledger-api` | Our task family |
| Revision | **1 (LATEST)** | Current revision |
| Service name | `finedge-ledger-api-svc` | Descriptive name for the service |
| Service type | **Replica** | Maintains N replicas (vs Daemon = one per instance) |
| Desired tasks | `2` | Two tasks for high availability across AZs |

> **Why desiredCount=2 and not 1?**
> With desiredCount=1, during a rolling deploy there is a brief period where
> the old task is stopped and the new one is still starting — your service
> has zero tasks serving traffic. With desiredCount=2 and minimumHealthyPercent=100,
> ECS always keeps at least 2 tasks running during deploys.
> Additionally, running in 2 AZs gives you resilience if one AZ has issues.

**Deployment options — expand:**

| Field | Value | Why |
|---|---|---|
| Deployment type | **Rolling update** | Replace tasks gradually, not all at once |
| Min running tasks | `100` % | Never drop below desired count |
| Max running tasks | `200` % | Allow 2x tasks during deploy (starts new before stopping old) |

**Failure detection — expand:**

| Field | Value | Why |
|---|---|---|
| Use the circuit breaker | ✅ **On** | Detects bad deploys automatically |
| Enable rollback | ✅ **On** | Auto-revert to last working version |

> **Always enable both circuit breaker AND rollback in production.**
> Circuit breaker without rollback stops the bad deploy but leaves the
> service in a failed state — you still need to manually intervene.
> With rollback enabled, ECS automatically reverts to the last COMPLETED
> deployment. Zero manual steps required at 3 AM.

### 5d — Networking Section

| Field | Value | Why |
|---|---|---|
| VPC | Default VPC | Must match ALB and target group |
| Subnets | ✅ `SUBNET_1` (us-east-1a) | Select both subnets for AZ distribution |
|          | ✅ `SUBNET_2` (us-east-1b) | |
| Security group | Select `finedge-task-sg` | Tasks accept traffic only from ALB |
| Public IP | **Turned off** | Tasks are private; ALB handles public access |

> **Why Turn off Public IP for tasks now?**
> In Demo 04 we needed a public IP so the task could pull the ECR image.
> Now the task security group only allows traffic from `finedge-alb-sg`.
> With no public IP, the task cannot reach ECR to pull images.
>
> **Resolution for this demo:** Keep **Turned on** since we are using
> the default VPC with only public subnets and no VPC endpoints.
> In production: private subnets + ECR VPC endpoint = no public IP needed.
> We note this as a limitation and cover the production pattern in Demo 11.

Set Public IP to **Turned on** for this demo (default VPC limitation).

### 5e — Load Balancing Section

| Field | Value | Why |
|---|---|---|
| Load balancer type | **Application Load Balancer** | |
| Load balancer | **Use an existing load balancer** | We created `finedge-alb` |
| Load balancer | Select `finedge-alb` | |
| Listener | **Use an existing listener** | |
| Listener | Select `80:HTTP` | The listener we created |
| Target group | **Use an existing target group** | |
| Target group name | Select `finedge-tg` | |

**Health check grace period:**

| Field | Value | Why |
|---|---|---|
| Health check grace period | `30` seconds | Node.js starts in ~1-2s; 30s is generous |

> **How to set correctly for your app:**
> Grace period = time from task RUNNING until your app is ready to serve.
> Node.js/Go/Python: 15–30 seconds (fast startup)
> Java/Spring Boot: 90–180 seconds (JVM + Spring context initialization)
> Set too low → ECS kills tasks that are still starting up → deploy loops
> Set too high → failed tasks consume resources for too long

Click **Create** (bottom right).

---

## Step 6: Verify the Service Is Running

### 6a — Watch Service Stabilise via Console

**Navigate to:** ECS → Clusters → `finedge-cluster` → **Services** tab →
click `finedge-ledger-api-svc`

The service detail page shows:

```
Service: finedge-ledger-api-svc
Status:  ACTIVE

Deployments tab:
  Status      Tasks   Rollout state
  PRIMARY     2/2     IN_PROGRESS → COMPLETED (takes ~2 min)

Tasks tab:
  Task ID      Status    Health
  abc123...    RUNNING   HEALTHY
  def456...    RUNNING   HEALTHY
```

Wait until both tasks show `RUNNING` and `HEALTHY` and the deployment
rollout state shows `COMPLETED`.

### 6b — Verify ALB Target Registration

**Navigate to:** EC2 → Target Groups → `finedge-tg` → **Targets** tab

```
Registered targets:
  IP Address    Port  Zone         Status
  10.0.1.45    3000  us-east-1a   healthy ← task 1 ENI private IP
  10.0.2.12    3000  us-east-1b   healthy ← task 2 ENI private IP
```

Both task IPs registered and healthy — traffic flows through the ALB.

### 6c — Test via ALB DNS Name

```bash
# Health check
curl http://${ALB_DNS}/health
```

**Expected output:**
```json
{"status":"ok","version":"1.0.0","timestamp":"2026-05-03T11:00:00.000Z"}
```

```bash
# Ledger API
curl http://${ALB_DNS}/api/ledger
```

**Expected output:**
```json
{"account":"ACC-001","currency":"CAD","balance":12450.75,...}
```

This DNS name (`finedge-alb-xxx.us-east-1.elb.amazonaws.com`) is stable.
It does not change when tasks restart, redeploy, or scale.

### 6d — Kill a Task and Watch Self-Healing

Stop one task manually to observe the service scheduler replace it:

**Navigate to:** ECS → Clusters → `finedge-cluster` → Tasks tab →
select one task → **Stop** → confirm

Now watch the Tasks tab. Within 15–30 seconds you should see:
```
Task abc123  STOPPED   (the one you stopped)
Task def456  RUNNING   HEALTHY
Task ghi789  PENDING   (new task being started by the service scheduler)
```

The service scheduler detected the task count dropped below desiredCount=2
and immediately started a replacement. The ALB continued routing all traffic
to the surviving task during this period.

---

## Step 7: Trigger a Rolling Deployment

We simulate a new code release by registering a new task definition revision
with a different image tag and updating the service.

### 7a — Push Image v1.0.1 to ECR

If you pushed v1.0.1 in Demo 02, skip this. If not:

```bash
cd aws-ecs/01-ecr-foundation/src/app

# Build v1.0.1
docker build \
  --tag "${ECR_REGISTRY}/finedge/ledger-api:v1.0.1" \
  .

# Authenticate and push
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$ECR_REGISTRY"

docker push "${ECR_REGISTRY}/finedge/ledger-api:v1.0.1"
```

### 7b — Register Task Definition Revision 2

**Navigate to:** ECS → Task definitions → `finedge-ledger-api` →
**Create new revision** → **Create new revision with JSON**

In the JSON editor, find the image field and change `v1.0.0` to `v1.0.1`:

```json
"image": "165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:v1.0.1"
```

Click **Create**.

Result: `finedge-ledger-api:2` is now registered (revision 2 with v1.0.1 image).

### 7c — Update the Service to Use Revision 2

**Navigate to:** ECS → Clusters → `finedge-cluster` → Services →
`finedge-ledger-api-svc` → **Update service** (top right)

| Field | Change to | Why |
|---|---|---|
| Revision | **2 (LATEST)** | Deploy the new task definition |

Leave all other settings unchanged. Click **Update**.

### 7d — Watch the Rolling Deploy

**Navigate to:** Service → **Deployments** tab

```
Deployments:
  Status      Tasks    Rollout state    Task definition
  PRIMARY     0/2      IN_PROGRESS      finedge-ledger-api:2  ← new
  ACTIVE      2/2      COMPLETED        finedge-ledger-api:1  ← old (still running)
```

The deploy progresses:
```
t=0s   Service starts 2 new tasks with revision 2
t=30s  New tasks reach RUNNING state
t=60s  New tasks pass 2 ALB health checks → registered in target group
t=90s  Old tasks deregistered from ALB → connection draining starts
t=120s Old tasks stopped
t=120s Deployment: PRIMARY 2/2 COMPLETED
```

**While the deploy is running**, continuously curl the ALB:

```bash
# Run in a loop to see continuous traffic
while true; do
  curl -s http://${ALB_DNS}/health | python3 -m json.tool
  sleep 2
done
```

You should see continuous responses throughout — no errors, no gaps.
This confirms zero-downtime rolling deploy.

---

## Step 8: Simulate a Bad Deploy and Watch Circuit Breaker

We deliberately deploy a broken image to watch the circuit breaker detect
the failure and automatically roll back.

### 8a — Register a Bad Task Definition (Revision 3)

**Navigate to:** ECS → Task definitions → `finedge-ledger-api` →
**Create new revision with JSON**

Change the image to a non-existent tag:
```json
"image": "165015980598.dkr.ecr.us-east-1.amazonaws.com/finedge/ledger-api:does-not-exist"
```

Click **Create**. Result: revision 3 registered (broken image).

### 8b — Update Service to Revision 3

**Navigate to:** Service → **Update service** → change Revision to `3` → Update.

### 8c — Watch the Circuit Breaker in Action

**Navigate to:** Service → **Deployments** tab

```
t=0s    PRIMARY  0/2  IN_PROGRESS  revision 3 (bad)
        ACTIVE   2/2  COMPLETED    revision 2 (old — still serving traffic)

t=30s   Tasks fail to start (cannot pull non-existent image)
        failedTasks count begins incrementing

t=90s   Circuit breaker threshold reached (4 failures for desiredCount=2)
        Rollout state: FAILED
        Reason: "ECS deployment circuit breaker: task definition
                 failed to reach a steady state"

t=91s   Rollback begins (rollback=true)
        New PRIMARY: revision 2 (previous COMPLETED)
        Rollout state: IN_PROGRESS → COMPLETED

t=180s  Service back to normal:
        PRIMARY  2/2  COMPLETED  revision 2 ✅
```

During this entire sequence, the ALB kept routing traffic to the 2
running tasks from revision 2 — the old tasks were never deregistered
because the circuit breaker caught the bad deploy before touching them.

**Check the service events for the circuit breaker message:**

**Navigate to:** Service → **Events** tab

```
Events:
  10:35:01  service finedge-ledger-api-svc was unable to place a task
            because no container instance met all of its requirements.
  10:35:30  service finedge-ledger-api-svc deployment failed, rolling back.
  10:36:00  service finedge-ledger-api-svc has reached a steady state.
```

---

## Verify Final State — Complete Checklist

### Console Verification

**ECS Service:**
Navigate to ECS → Clusters → `finedge-cluster` → Services →
`finedge-ledger-api-svc`

```
Status:           ACTIVE
Running tasks:    2 / 2
Deployments:      1 PRIMARY — COMPLETED — finedge-ledger-api:2
Circuit breaker:  enabled, rollback: enabled
```

**ALB Target Group:**
Navigate to EC2 → Target Groups → `finedge-tg` → Targets tab
```
Both task IPs registered as: healthy
```

**ALB:**
Navigate to EC2 → Load Balancers → `finedge-alb`
```
State:          Active
DNS name:       finedge-alb-xxx.us-east-1.elb.amazonaws.com
Listener:       HTTP:80 → finedge-tg
```

**Service deployment history:**
Navigate to ECS → Clusters → `finedge-cluster` → Services →
`finedge-ledger-api-svc` → **Deployments** tab

You should see all three deployments (revision 1 initial, revision 2 good,
revision 3 failed + rolled back), each with a timestamp and rollout state.

### CLI Verification

```bash
# 1. Service is ACTIVE with 2 running tasks
aws ecs describe-services \
  --cluster "$CLUSTER_NAME" \
  --services "finedge-ledger-api-svc" \
  --query 'services[0].{Status:status,Running:runningCount,Desired:desiredCount}' \
  --output table

# 2. ALB target group has 2 healthy targets
aws elbv2 describe-target-health \
  --target-group-arn "$TG_ARN" \
  --query 'TargetHealthDescriptions[*].{IP:Target.Id,Port:Target.Port,Health:TargetHealth.State}' \
  --output table

# 3. Service responds through ALB
curl -s http://${ALB_DNS}/health | python3 -m json.tool
```

---

## Cost Estimate

### Per-Resource Breakdown

| Resource | Free Tier | Estimated Cost | Notes |
|---|---|---|---|
| ALB | No free tier | ~$0.016/hour (~$0.38/day) | Fixed LCU charge + per-LCU |
| ALB LCU | Included | ~$0.008/LCU-hour | Based on requests, connections, bandwidth |
| Fargate 0.25 vCPU × 2 tasks | No free tier | ~$0.020/hour | 2 × $0.01012/hr |
| Fargate 0.5 GB × 2 tasks | No free tier | ~$0.004/hour | 2 × $0.002223/hr |
| ECR storage | 500MB free | ~$0.01/month | Images from Demo 02 |
| CloudWatch logs | 5GB/month free | ~$0 | Minimal traffic |
| **Hourly total** | — | **~$0.04/hour** | |
| **Daily total** | — | **~$0.97/day** | Stop when not using! |
| **Monthly if left running** | — | **~$29/month** | Never leave running |

> **The ALB is the main cost in this demo.** It charges ~$0.38/day even
> with zero traffic. Always delete it during cleanup.

### Cost Optimisation Tips

```
1. Delete the ALB immediately after the demo — it charges whether idle or not.
   An ALB running 24/7 with no traffic still costs ~$11.50/month.

2. For development environments: use a single shared ALB with path-based
   routing to multiple services — split the fixed cost across many services.

3. desiredCount=0 stops Fargate tasks (no Fargate charges) but keeps the
   service configuration intact. The ALB still charges.
   aws ecs update-service --cluster $CLUSTER --service $SVC --desired-count 0

4. In production: use Reserved Capacity for Fargate (Compute Savings Plans)
   for predictable workloads — up to 37% savings.
```

---

## Lessons Learned

### Always Use `ip` Target Type for Fargate — Never `instance`

This is the single most common ECS + ALB misconfiguration. Fargate tasks
use awsvpc network mode — each task gets its own ENI and private IP, not
an EC2 instance ID. The `instance` target type looks for an EC2 instance
behind the target — there is none for Fargate. ECS cannot register tasks
with an `instance` type target group. The service health checks fail.
Tasks cycle endlessly. Always use `ip` target type for Fargate.

### The Task Security Group Must Allow Traffic from the ALB Security Group

The most reliable way to allow ALB → task traffic is to reference the
ALB security group as the source in the task security group inbound rule,
not a CIDR block. Using a CIDR (e.g. the VPC CIDR) allows any resource
in the VPC to reach your tasks — not just the ALB. Referencing the SG
is dynamic: it automatically covers the ALB's IP addresses as they change
during AZ failovers and ALB scaling events.

### Never Register Targets Manually in an ECS-Managed Target Group

ECS manages target registration automatically — it registers a task's
private IP when the task enters RUNNING state and deregisters it before
stopping. Manual registration creates orphan entries. ECS may also
deregister your manual entries unexpectedly. Leave the target group
empty at creation time; ECS populates it.

### The Health Check Grace Period Is Your Protection Against Deploy Loops

If `healthCheckGracePeriodSeconds` is set too low (or 0), ECS starts
evaluating ALB health check results immediately when the task enters
RUNNING state. If your app takes 20 seconds to initialise but the grace
period is 10 seconds, the ALB health check fails during startup, ECS
marks the task unhealthy, stops it, starts a new one — which also fails
during startup. This creates a deploy loop where tasks keep cycling.
Set the grace period to at least 2x your app's startup time.

### Circuit Breaker Threshold Is Based on Desired Count

The circuit breaker failure threshold is dynamic:
- desiredCount 1–9: threshold = min(10, 2 × desiredCount)
- desiredCount 10+: threshold = min(200, desiredCount)

For desiredCount=2: threshold = 4 failed task launches before rollback.
For desiredCount=10: threshold = 10 failed task launches.
You cannot configure this threshold — it is calculated by ECS automatically.

### Service Deployment History Is Retained for 90 Days

Every service deployment — successful, failed, or rolled back — is retained
for 90 days and visible in the ECS console Deployments tab and via the
`listServiceDeployments` API. This gives you a complete audit trail of
what ran, when, and with which task definition revision. Use this during
incident reviews to answer "what was deployed when the incident started?"

### Rolling Deploy Zero-Downtime Requires desiredCount ≥ 2

With desiredCount=1 and minimumHealthyPercent=100, ECS cannot stop the
old task (that would drop below minimum) and cannot start a new task
(that would exceed maximum if maximumPercent=100). The deploy stalls.
With maximumPercent=200, ECS starts the new task first, then stops the
old one — but with only 1 desired task, there is a brief moment with
only the new (starting) task, which may not yet be serving traffic.
True zero-downtime rolling deploys require desiredCount ≥ 2.

### ECS Resolves Image Tags to Digests at Deploy Time

When the ECS service scheduler starts tasks for a new deployment, it
resolves the image tag (e.g. `v1.0.0`) to a specific image digest
(`sha256:abc123...`) using the first task as the reference. All
subsequent tasks in that deployment use the resolved digest — not the tag.
This means even if `:v1.0.0` were mutable (which Demo 02's immutability
prevents), the service deployment is consistent across all task instances.
The resolved digest is visible in the task detail page under Container.

---

## What's Deprecated — Do NOT Use

| Deprecated | Use Instead | Why |
|---|---|---|
| Classic Load Balancer | ALB for HTTP workloads | Classic LB is legacy, limited features |
| `instance` target type with Fargate | `ip` target type | instance does not work with awsvpc / Fargate |
| Manual target registration in ECS-managed TG | Let ECS manage it | ECS deregisters manual entries |
| `healthCheckGracePeriodSeconds: 0` | Set appropriate grace period | Zero causes deploy loops for any non-instant app |
| Circuit breaker without rollback | Enable both together | Without rollback, failed deploy still requires manual intervention |
| Single AZ ALB | Multi-AZ (2+ subnets) | Single AZ = single point of failure |
| Hardcoded task IP in downstream services | ALB DNS name | Task IPs change on every restart |

---

## Cleanup — Tear Down Everything

Run in order. The ALB must be deleted before security groups.

### Console Cleanup Steps

1. **ECS Service — scale to 0 first:**
   ECS → `finedge-cluster` → Services → `finedge-ledger-api-svc` →
   Update service → Desired tasks: `0` → Update
   Wait until Tasks tab shows 0 running tasks.

2. **ECS Service — delete:**
   Services → `finedge-ledger-api-svc` → Delete service → confirm

3. **Deregister task definitions:**
   Task definitions → `finedge-ledger-api` → select revisions 2, 3 →
   Actions → Deregister

4. **Delete ALB:**
   EC2 → Load Balancers → `finedge-alb` → Actions → Delete → confirm

5. **Delete Target Group:**
   EC2 → Target Groups → `finedge-tg` → Actions → Delete → confirm

6. **Delete Security Groups** (ALB SG first, then Task SG):
   EC2 → Security Groups → `finedge-alb-sg` → Actions → Delete
   EC2 → Security Groups → `finedge-task-sg` → Actions → Delete

   > Delete ALB SG before Task SG. The Task SG has an inbound rule
   > referencing the ALB SG — if ALB SG is deleted first, this rule
   > is automatically removed and Task SG can then be deleted cleanly.

7. **Keep from Demo 04** (still needed for future demos):
   - `finedge-cluster` ✅ keep
   - `ecsTaskExecutionRole` ✅ keep
   - `/ecs/finedge-ledger-api` log group ✅ keep
   - `finedge-ledger-api:1` task definition ✅ keep

### CLI Cleanup

```bash
# 1. Scale service to 0 (stops all tasks — no Fargate charges)
aws ecs update-service \
  --cluster "$CLUSTER_NAME" \
  --service "finedge-ledger-api-svc" \
  --desired-count 0

# Wait ~30 seconds for tasks to stop, then:

# 2. Delete the service
aws ecs delete-service \
  --cluster "$CLUSTER_NAME" \
  --service "finedge-ledger-api-svc" \
  --force

# 3. Deregister task definitions 2 and 3
aws ecs deregister-task-definition --task-definition "${TASK_FAMILY}:2"
aws ecs deregister-task-definition --task-definition "${TASK_FAMILY}:3"

# 4. Get ALB ARN and delete it
ALB_ARN=$(aws elbv2 describe-load-balancers \
  --names "finedge-alb" \
  --query 'LoadBalancers[0].LoadBalancerArn' --output text)
aws elbv2 delete-load-balancer --load-balancer-arn "$ALB_ARN"

# Wait ~30 seconds for ALB deletion, then delete target group and SGs:

# 5. Delete target group
aws elbv2 delete-target-group --target-group-arn "$TG_ARN"

# 6. Delete security groups (ALB SG first)
aws ec2 delete-security-group --group-id "$ALB_SG"
aws ec2 delete-security-group --group-id "$TASK_SG"

echo "Cleanup complete."
```

### Verify Cleanup

```bash
# Service is gone
aws ecs list-services --cluster "$CLUSTER_NAME" --output text
# Expected: (empty)

# ALB is gone
aws elbv2 describe-load-balancers --names "finedge-alb" 2>&1 | grep -c "not found"
# Expected: 1

# Security groups are gone
aws ec2 describe-security-groups \
  --filters "Name=group-name,Values=finedge-alb-sg,finedge-task-sg" \
  --query 'SecurityGroups[*].GroupName' --output text
# Expected: (empty)
```

---

## Quick CLI Reference

| What you need | Command |
|---|---|
| List services in cluster | `aws ecs list-services --cluster <cluster>` |
| Describe service (status, task count) | `aws ecs describe-services --cluster <cluster> --services <service>` |
| Update service (rolling deploy) | `aws ecs update-service --cluster <cluster> --service <service> --task-definition <family>:<rev>` |
| Scale service to 0 | `aws ecs update-service --cluster <cluster> --service <service> --desired-count 0` |
| Check ALB target health | `aws elbv2 describe-target-health --target-group-arn <arn>` |
| Get ALB DNS name | `aws elbv2 describe-load-balancers --names <name> --query 'LoadBalancers[0].DNSName'` |
| Check active identity | `aws sts get-caller-identity` |

---

## What's Next

**Demo 06: Auto Scaling — CPU/Memory Triggers, Step and Target Tracking**

The service now runs 2 tasks. But what happens during a traffic spike?
In Demo 06 we add Application Auto Scaling to the ECS service — CPU-based
target tracking that automatically adds tasks when load increases and removes
them when load drops. We also configure step scaling for more aggressive
scale-out during sudden spikes, and add scheduled scaling for predictable
traffic patterns.