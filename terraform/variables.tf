variable "aws_region" {
  description = "AWS region to deploy into."
  type        = string
  default     = "ap-south-1"
}

variable "app_name" {
  description = "Name used for the ECR repo, cluster, service and related resources."
  type        = string
  default     = "focusboard"
}

variable "container_port" {
  description = "Port the app listens on inside the container."
  type        = number
  default     = 8000
}

variable "image_tag" {
  description = "Image tag in ECR for the task definition. Use a git SHA in CI."
  type        = string
  default     = "latest"
}

variable "task_cpu" {
  description = "Fargate task CPU units (256 = 0.25 vCPU)."
  type        = string
  default     = "256"
}

variable "task_memory" {
  description = "Fargate task memory in MiB."
  type        = string
  default     = "512"
}

variable "desired_count" {
  description = "Number of tasks to run. Set 0 for the very first apply (before an image is pushed)."
  type        = number
  default     = 1
}

variable "allowed_cidr_blocks" {
  description = "CIDR blocks allowed to reach the app. Restrict to your IP (e.g. [\"203.0.113.7/32\"]) when testing."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}
