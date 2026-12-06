# FocusBoard — a task board you can deploy to AWS ECS (Fargate) from ECR

FocusBoard is a small, polished to-do app: priorities, due dates, tags, search, live stats with a
completion ring, overdue tracking, dark mode, and a JSON API. It is modelled on the
[`node-todo-cicd`](https://github.com/Cloud-Messenger/node-todo-cicd) project, but upgraded:

| `node-todo-cicd` (reference) | FocusBoard |
|---|---|
| Express + EJS, one list of strings | Zero-dependency Node server, REST API + single-page UI |
| Items are plain text | Priority, due date, tags, done state, stats |
| `node:12` image, runs as root | `node:22-alpine`, multi-stage build, tests run in the build, non-root user |
| No health endpoint | `/health` for Docker, ECS and load balancers |
| Jenkins -> Docker Hub | Jenkins **and** GitHub Actions -> **ECR -> ECS Fargate**, with Trivy scan |
| Terraform for local Docker | Terraform for ECR, ECS cluster, task, service, IAM, logs, security group |

Because it has **no npm dependencies**, there is nothing to `npm install`, the image is tiny, and the
attack surface is small.

## Project layout

```text
focusboard/
├── app.js                      # entry point (graceful SIGTERM shutdown for ECS)
├── src/
│   ├── server.js               # HTTP routes, static files, security headers
│   └── store.js                # task storage + validation (optional JSON-file persistence)
├── public/                     # UI: index.html, style.css, app.js, favicon.svg
├── test/app.test.js            # 10 tests (node:test, no dependencies)
├── Dockerfile                  # multi-stage: test -> slim runtime, non-root
├── docker-compose.yaml         # local run
├── ecs/task-definition.json    # Fargate task definition template
├── scripts/deploy.sh           # one-command ECR + ECS deploy (AWS CLI)
├── scripts/cleanup.sh          # delete everything to stop charges
├── terraform/                  # same infrastructure as code
├── Jenkinsfile                 # CI/CD on Jenkins
├── .github/workflows/deploy.yml# CI/CD on GitHub Actions (OIDC, no stored keys)
└── sonar-project.properties    # optional SonarQube config
```

## 1. Run it locally

```bash
npm test                       # 10 tests
npm start                      # http://localhost:8000
# or with Docker:
docker compose up --build
```

Useful endpoints: `GET /health`, `GET /api/tasks`, `POST /api/tasks`, `PATCH /api/tasks/:id`,
`DELETE /api/tasks/:id`, `DELETE /api/tasks?completed=true`, `GET /api/stats`.

```bash
curl -X POST localhost:8000/api/tasks -H 'Content-Type: application/json' \
  -d '{"title":"Ship to ECS","priority":"high","due":"2030-01-31","tags":["aws"]}'
```

## 2. Deploy to AWS — pick ONE path

### Prerequisites
- An AWS account and an IAM user/role with ECR, ECS, IAM (role creation), EC2 (security groups), CloudWatch Logs permissions
- `docker`, `aws` CLI v2 (`aws sts get-caller-identity` must work), `jq`
- A default VPC in your region (every account has one unless it was deleted)

### Path A — AWS CLI script (fastest)

```bash
chmod +x scripts/*.sh
AWS_REGION=ap-south-1 ./scripts/deploy.sh
```

It creates the ECR repo, builds and pushes the image (as `linux/amd64`, which Fargate needs), creates the
log group, IAM execution role, cluster, security group (port 8000), registers the task and creates the
service. At the end it prints `http://<public-ip>:8000`. Re-running it deploys a new image version.

### Path B — Terraform

```bash
cd terraform
cp terraform.tfvars.example terraform.tfvars
terraform init

# 1) Create the registry first, so there is somewhere to push the image
terraform apply -target=aws_ecr_repository.app

# 2) Build and push the image
REGION=ap-south-1
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $ACCOUNT.dkr.ecr.$REGION.amazonaws.com
docker build --platform linux/amd64 -t $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/focusboard:latest ..
docker push $ACCOUNT.dkr.ecr.$REGION.amazonaws.com/focusboard:latest

# 3) Create everything else
terraform apply
terraform output -raw find_public_ip_command | bash      # prints the public IP
```

Open `http://<public-ip>:8000`.

### Path C — Manual (what the handbook in the reference repo teaches)

1. `docker build --platform linux/amd64 -t focusboard .` and run it locally to verify.
2. ECR: create a repository named `focusboard`, log in, tag, push.
3. ECS: create a **Fargate** cluster, a task execution role (`AmazonECSTaskExecutionRolePolicy`),
   a task definition (use `ecs/task-definition.json` as a guide: port **8000**, `awslogs` logging).
4. Run the task/service in a public subnet with a security group allowing TCP 8000, then open the task's public IP.

## 3. CI/CD

Both pipelines do the same thing: test -> build -> Trivy scan -> push to ECR (tagged with the git SHA) -> register a
new task definition -> update the ECS service and wait until it is stable. **Deploy once with Path A or B first**
so the cluster and service exist.

### GitHub Actions (`.github/workflows/deploy.yml`)
1. In AWS IAM, add the GitHub OIDC identity provider (`token.actions.githubusercontent.com`).
2. Create a role trusted by your repo (`repo:<owner>/<repo>:ref:refs/heads/main`) with ECR push,
   `ecs:RegisterTaskDefinition`, `ecs:UpdateService`, `ecs:DescribeServices`, and `iam:PassRole` for `focusboard-task-execution-role`.
3. Add the role ARN as repository secret `AWS_ROLE_ARN`. Push to `main`.

### Jenkins (`Jenkinsfile`)
Agent needs docker, aws cli, jq, trivy and an IAM instance role (same permissions as above).
Set the `AWS_REGION`/names at the top of the file. Tick `RUN_SONAR` if you have SonarQube configured.

## 4. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Task stops with `CannotPullContainerError` | Wrong image URI/tag, or no route to ECR | Check the image exists in ECR; keep `assignPublicIp=ENABLED` in a public subnet |
| `exec format error` in logs | Image built for ARM (e.g. on Apple Silicon) | Build with `--platform linux/amd64` (the scripts already do) |
| Browser times out | Security group doesn't allow 8000 | Allow inbound TCP 8000 from your IP |
| No logs | Log group missing or role lacks permission | Create `/ecs/focusboard`; attach `AmazonECSTaskExecutionRolePolicy` |
| Task keeps restarting | Failing health check | `aws logs tail /ecs/focusboard --follow` |

Fastest signal: `aws ecs describe-tasks --cluster focusboard-cluster --tasks <task-arn> --query 'tasks[0].[lastStatus,stoppedReason]'`

## 5. Clean up (stop the bill)

```bash
./scripts/cleanup.sh                 # if you used Path A
terraform -chdir=terraform destroy   # if you used Path B
```

## Notes and production hardening

- **Data is in memory.** Tasks reset when the container restarts, which is expected on Fargate (ephemeral disk).
  For durable data, mount an EFS volume and set `DATA_FILE`, or move storage to DynamoDB/RDS.
- **Public IP changes** on every new task. For a stable URL and HTTPS, put an Application Load Balancer
  (plus ACM certificate and Route 53) in front, and run 2+ tasks across subnets.
- Use immutable tags (git SHA) instead of `latest` in production — the pipelines already do.
- Restrict `allowed_cidr_blocks` / the security group while testing. Never commit AWS keys.
