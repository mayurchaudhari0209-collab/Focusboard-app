output "ecr_repository_url" {
  description = "Push your image here."
  value       = aws_ecr_repository.app.repository_url
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "ecs_service_name" {
  value = aws_ecs_service.app.name
}

output "find_public_ip_command" {
  description = "Run this after the task is RUNNING to print the app's public IP."
  value       = <<-EOT
    TASK=$(aws ecs list-tasks --cluster ${aws_ecs_cluster.main.name} --service-name ${aws_ecs_service.app.name} --region ${var.aws_region} --query 'taskArns[0]' --output text)
    ENI=$(aws ecs describe-tasks --cluster ${aws_ecs_cluster.main.name} --tasks $TASK --region ${var.aws_region} --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value | [0]" --output text)
    aws ec2 describe-network-interfaces --network-interface-ids $ENI --region ${var.aws_region} --query 'NetworkInterfaces[0].Association.PublicIp' --output text
  EOT
}
