#!/usr/bin/env bash
# One-command deploy of FocusBoard to ECR + ECS Fargate using only the AWS CLI.
# Safe to re-run: every step checks whether the resource already exists.
#
# Usage:
#   AWS_REGION=ap-south-1 ./scripts/deploy.sh
#
# Requires: docker, aws cli v2 (configured: `aws sts get-caller-identity` works), jq.
set -euo pipefail

REGION="${AWS_REGION:-ap-south-1}"
APP="${APP_NAME:-focusboard}"
CLUSTER="${CLUSTER_NAME:-${APP}-cluster}"
SERVICE="${SERVICE_NAME:-${APP}-service}"
FAMILY="${APP}-task"
ROLE="${APP}-task-execution-role"
SG_NAME="${APP}-sg"
LOG_GROUP="/ecs/${APP}"
PORT=8000
TAG="${IMAGE_TAG:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for bin in docker aws jq; do
  command -v "$bin" >/dev/null || { echo "Missing required tool: $bin" >&2; exit 1; }
done

step() { printf '\n==> %s\n' "$*"; }

step "Checking AWS identity"
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
IMAGE="${REGISTRY}/${APP}:${TAG}"
echo "Account: ${ACCOUNT_ID}  Region: ${REGION}  Image: ${IMAGE}"

step "ECR repository"
if ! aws ecr describe-repositories --repository-names "$APP" --region "$REGION" >/dev/null 2>&1; then
  aws ecr create-repository --repository-name "$APP" --region "$REGION" \
    --image-scanning-configuration scanOnPush=true >/dev/null
  echo "Created ECR repository ${APP}"
else
  echo "ECR repository ${APP} already exists"
fi

step "Build (linux/amd64) and push image"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"
docker build --platform linux/amd64 -t "${APP}:${TAG}" "$ROOT"
docker tag "${APP}:${TAG}" "$IMAGE"
docker push "$IMAGE"

step "CloudWatch log group"
aws logs create-log-group --log-group-name "$LOG_GROUP" --region "$REGION" 2>/dev/null || true
aws logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days 14 --region "$REGION"

step "Task execution IAM role"
if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{
    "Version": "2012-10-17",
    "Statement": [{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole"}]
  }' >/dev/null
  aws iam attach-role-policy --role-name "$ROLE" \
    --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
  echo "Created role ${ROLE} (waiting for IAM propagation...)"
  sleep 10
else
  echo "Role ${ROLE} already exists"
fi

step "ECS cluster"
STATUS="$(aws ecs describe-clusters --clusters "$CLUSTER" --region "$REGION" \
  --query 'clusters[0].status' --output text 2>/dev/null || true)"
if [ "$STATUS" != "ACTIVE" ]; then
  aws ecs create-cluster --cluster-name "$CLUSTER" --region "$REGION" \
    --settings name=containerInsights,value=enabled >/dev/null
  echo "Created cluster ${CLUSTER}"
else
  echo "Cluster ${CLUSTER} already exists"
fi

step "Networking (default VPC)"
VPC_ID="$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --region "$REGION" \
  --query 'Vpcs[0].VpcId' --output text)"
if [ -z "$VPC_ID" ] || [ "$VPC_ID" = "None" ]; then
  echo "No default VPC in ${REGION}. Create one or use the Terraform setup." >&2
  exit 1
fi
SUBNETS="$(aws ec2 describe-subnets --filters Name=vpc-id,Values="$VPC_ID" Name=default-for-az,Values=true \
  --region "$REGION" --query 'Subnets[].SubnetId' --output text | tr '\t' ',')"

SG_ID="$(aws ec2 describe-security-groups --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC_ID" \
  --region "$REGION" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)"
if [ -z "$SG_ID" ] || [ "$SG_ID" = "None" ]; then
  SG_ID="$(aws ec2 create-security-group --group-name "$SG_NAME" --description "FocusBoard ${PORT}" \
    --vpc-id "$VPC_ID" --region "$REGION" --query GroupId --output text)"
  aws ec2 authorize-security-group-ingress --group-id "$SG_ID" --protocol tcp --port "$PORT" \
    --cidr "${ALLOWED_CIDR:-0.0.0.0/0}" --region "$REGION" >/dev/null
  echo "Created security group ${SG_ID} (port ${PORT} open to ${ALLOWED_CIDR:-0.0.0.0/0})"
else
  echo "Security group ${SG_ID} already exists"
fi

step "Register task definition"
TASK_JSON="$(mktemp)"
trap 'rm -f "$TASK_JSON"' EXIT
sed -e "s|__ACCOUNT_ID__|${ACCOUNT_ID}|g" -e "s|__IMAGE__|${IMAGE}|g" -e "s|__REGION__|${REGION}|g" \
  "$ROOT/ecs/task-definition.json" > "$TASK_JSON"
TASK_ARN="$(aws ecs register-task-definition --cli-input-json "file://${TASK_JSON}" --region "$REGION" \
  --query 'taskDefinition.taskDefinitionArn' --output text)"
echo "Registered ${TASK_ARN}"

step "Create or update ECS service"
SVC_STATUS="$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" --region "$REGION" \
  --query 'services[0].status' --output text 2>/dev/null || true)"
if [ "$SVC_STATUS" = "ACTIVE" ]; then
  aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --task-definition "$TASK_ARN" \
    --force-new-deployment --region "$REGION" >/dev/null
  echo "Updated service ${SERVICE}"
else
  aws ecs create-service --cluster "$CLUSTER" --service-name "$SERVICE" --task-definition "$TASK_ARN" \
    --desired-count "${DESIRED_COUNT:-1}" --launch-type FARGATE --region "$REGION" \
    --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${SG_ID}],assignPublicIp=ENABLED}" \
    >/dev/null
  echo "Created service ${SERVICE}"
fi

step "Waiting for the service to become stable (a few minutes)"
aws ecs wait services-stable --cluster "$CLUSTER" --services "$SERVICE" --region "$REGION"

step "Finding the public IP"
TASK="$(aws ecs list-tasks --cluster "$CLUSTER" --service-name "$SERVICE" --region "$REGION" \
  --query 'taskArns[0]' --output text)"
ENI="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --region "$REGION" \
  --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value | [0]" --output text)"
IP="$(aws ec2 describe-network-interfaces --network-interface-ids "$ENI" --region "$REGION" \
  --query 'NetworkInterfaces[0].Association.PublicIp' --output text)"

printf '\nDone. FocusBoard is live at: http://%s:%s\n' "$IP" "$PORT"
printf 'Logs: aws logs tail %s --follow --region %s\n' "$LOG_GROUP" "$REGION"
