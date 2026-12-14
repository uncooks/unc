// The published images, built by .github/workflows/ci.yml `build-image`.
// runtime-dind takes the runtime target of the same build as its base, so the
// two images always come from one commit and one architecture.

// Registry and repository the image names go under.
variable "IMAGE_REPOSITORY" {
  default = "ghcr.io/uncooks/unc"
}

variable "PUSH" {
  default = "false"
}

variable "UNC_COMMIT_SHA" {
  default = ""
}

// Labels from docker/metadata-action's bake file land here.
target "docker-metadata-action" {}

// Each image is pushed by digest. The workflow's build-manifest job tags the
// multi-platform manifest.
function "image_output" {
  params = [name]
  result = "type=image,name=${IMAGE_REPOSITORY}/${name},push-by-digest=true,name-canonical=true,push=${PUSH}"
}

target "app" {
  inherits   = ["docker-metadata-action"]
  context    = "."
  dockerfile = "Dockerfile.app"
  args       = { UNC_COMMIT_SHA = UNC_COMMIT_SHA }
  output     = [image_output("app")]
}

target "runtime" {
  inherits   = ["docker-metadata-action"]
  context    = "."
  dockerfile = "Dockerfile.runtime"
  output     = [image_output("runtime")]
}

// `FROM ${BASE_IMAGE}` resolves to the named context, which is the runtime target.
target "runtime-dind" {
  inherits   = ["docker-metadata-action"]
  context    = "."
  dockerfile = "Dockerfile.runtime+dind"
  contexts   = { unc-runtime = "target:runtime" }
  args       = { BASE_IMAGE = "unc-runtime" }
  output     = [image_output("runtime-dind")]
}
