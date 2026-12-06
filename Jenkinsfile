// Jenkins pipeline: test -> (optional Sonar) -> build -> Trivy scan -> push to ECR -> deploy to ECS.
//
// Requirements on the Jenkins agent: docker, aws cli v2, jq, trivy.
// AWS access: attach an IAM instance role to the agent (recommended) with ECR push +
// ecs:RegisterTaskDefinition/UpdateService + iam:PassRole on the task execution role.
// Never store long-lived access keys in the repository.
pipeline {
    agent any

    parameters {
        booleanParam(name: 'RUN_SONAR', defaultValue: false, description: 'Run SonarQube analysis (needs a "Sonar" server + scanner tool configured)')
    }

    environment {
        AWS_REGION  = 'ap-south-1'
        APP_NAME    = 'focusboard'
        CLUSTER     = 'focusboard-cluster'
        SERVICE     = 'focusboard-service'
        IMAGE_TAG   = "${env.GIT_COMMIT ? env.GIT_COMMIT.take(7) : env.BUILD_NUMBER}"
    }

    options {
        timeout(time: 30, unit: 'MINUTES')
        disableConcurrentBuilds()
        timestamps()
    }

    stages {
        stage('Checkout') {
            steps {
                checkout scm
            }
        }

        stage('Unit tests') {
            steps {
                // Same Node version as the Dockerfile; no npm install needed (zero dependencies).
                sh 'docker run --rm -v "$PWD":/app -w /app node:22-alpine npm test'
            }
        }

        stage('SonarQube analysis') {
            when { expression { params.RUN_SONAR } }
            steps {
                script {
                    def scannerHome = tool 'Sonar'
                    withSonarQubeEnv('Sonar') {
                        sh "${scannerHome}/bin/sonar-scanner"
                    }
                }
            }
        }

        stage('Quality gate') {
            when { expression { params.RUN_SONAR } }
            steps {
                timeout(time: 5, unit: 'MINUTES') {
                    waitForQualityGate abortPipeline: true
                }
            }
        }

        stage('Build image') {
            steps {
                sh 'docker build --platform linux/amd64 -t ${APP_NAME}:${IMAGE_TAG} .'
            }
        }

        stage('Trivy scan') {
            steps {
                // Fail the build on HIGH/CRITICAL vulnerabilities that have a fix available.
                sh 'trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed ${APP_NAME}:${IMAGE_TAG}'
            }
        }

        stage('Push to ECR') {
            steps {
                sh '''
                    ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
                    REGISTRY=${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com
                    aws ecr describe-repositories --repository-names ${APP_NAME} --region ${AWS_REGION} >/dev/null 2>&1 || \
                      aws ecr create-repository --repository-name ${APP_NAME} --region ${AWS_REGION} \
                        --image-scanning-configuration scanOnPush=true
                    aws ecr get-login-password --region ${AWS_REGION} | docker login --username AWS --password-stdin ${REGISTRY}
                    docker tag ${APP_NAME}:${IMAGE_TAG} ${REGISTRY}/${APP_NAME}:${IMAGE_TAG}
                    docker tag ${APP_NAME}:${IMAGE_TAG} ${REGISTRY}/${APP_NAME}:latest
                    docker push ${REGISTRY}/${APP_NAME}:${IMAGE_TAG}
                    docker push ${REGISTRY}/${APP_NAME}:latest
                '''
            }
        }

        stage('Deploy to ECS') {
            steps {
                sh '''
                    ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
                    IMAGE=${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${APP_NAME}:${IMAGE_TAG}

                    # Render the task definition template with the new image.
                    sed -e "s|__ACCOUNT_ID__|${ACCOUNT_ID}|g" -e "s|__IMAGE__|${IMAGE}|g" -e "s|__REGION__|${AWS_REGION}|g" \
                      ecs/task-definition.json > task-definition.rendered.json

                    TASK_ARN=$(aws ecs register-task-definition --cli-input-json file://task-definition.rendered.json \
                      --region ${AWS_REGION} --query 'taskDefinition.taskDefinitionArn' --output text)

                    aws ecs update-service --cluster ${CLUSTER} --service ${SERVICE} \
                      --task-definition ${TASK_ARN} --force-new-deployment --region ${AWS_REGION}

                    aws ecs wait services-stable --cluster ${CLUSTER} --services ${SERVICE} --region ${AWS_REGION}
                '''
            }
        }
    }

    post {
        always {
            sh 'docker image prune -f || true'
            cleanWs()
        }
        success { echo 'FocusBoard deployed to ECS successfully.' }
        failure { echo 'Pipeline failed. Check the stage logs above.' }
    }
}
