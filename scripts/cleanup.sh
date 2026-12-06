#!/usr/bin/env bash
# Delete everything created by scripts/deploy.sh so you stop paying for it.
# Usage: AWS_REGION=ap-south-1 ./scripts/cleanup.sh
set -uo pipefail

REGION="${AWS_REGION:-ap-south-1}"
APP="${APP_NAME:-focusboard}"
CLUSTER="${CLUSTER_NAME:-${APP}-cluster}"
SERVICE="${SERVICE_NAME:-${APP}-service}"
ROLE="${APP}-task-execution-role"
SG_NAME="${APP}-sg"

read -r -p "This deletes ECS service/cluster, ECR repo '${APP}', IAM role, logs and security group in ${REGION}. Continue? [y/N] " ok
[ "$ok" = "y" ] || { echo "Aborted."; exit 0; }

echo "==> Scaling down and deleting service"
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --desired-count 0 --region "$REGION" >/dev/null 2>&1
aws ecs delete-service --cluster "$CLUSTER" --service "$SERVICE" --force --region "$REGION" >/dev/null 2>&1
aws ecs wait services-inactive --cluster "$CLUSTER" --services "$SERVICE" --region "$REGION" 2>/dev/null

echo "==> Deleting cluster"
aws ecs delete-cluster --cluster "$CLUSTER" --region "$REGION" >/dev/null 2>&1

echo "==> Deregistering task definitions"
for arn in $(aws ecs list-task-definitions --family-prefix "${APP}-task" --region "$REGION" \
    --query 'taskDefinitionArns[]' --output text 2>/dev/null); do
  aws ecs deregister-task-definition --task-definition "$arn" --region "$REGION" >/dev/null 2>&1
done

echo "==> Deleting ECR repository"
aws ecr delete-repository --repository-name "$APP" --force --region "$REGION" >/dev/null 2>&1

echo "==> Deleting log group"
aws logs delete-log-group --log-group-name "/ecs/${APP}" --region "$REGION" >/dev/null 2>&1

echo "==> Deleting IAM role"
aws iam detach-role-policy --role-name "$ROLE" \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy >/dev/null 2>&1
aws iam delete-role --role-name "$ROLE" >/dev/null 2>&1

echo "==> Deleting security group (may take a minute while the network interface is released)"
VPC_ID="$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --region "$REGION" \
  --query 'Vpcs[0].VpcId' --output text)"
SG_ID="$(aws ec2 describe-security-groups --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC_ID" \
  --region "$REGION" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null)"
if [ -n "$SG_ID" ] && [ "$SG_ID" != "None" ]; then
  for _ in 1 2 3 4 5 6; do
    aws ec2 delete-security-group --group-id "$SG_ID" --region "$REGION" >/dev/null 2>&1 && break
    sleep 15
  done
fi

echo "Cleanup finished."
