#[derive(Clone, Copy, Debug)]
pub struct ExecutionIdentity {
    pub generation: u64,
    pub incarnation_id: uuid::Uuid,
}

impl ExecutionIdentity {
    pub fn new() -> Self {
        Self {
            generation: 1,
            incarnation_id: uuid::Uuid::new_v4(),
        }
    }

    pub fn matches(self, generation: Option<u64>, incarnation_id: Option<uuid::Uuid>) -> bool {
        generation == Some(self.generation) && incarnation_id == Some(self.incarnation_id)
    }
}

#[cfg(test)]
mod tests {
    use super::ExecutionIdentity;

    #[test]
    fn matches_only_the_current_execution() {
        let identity = ExecutionIdentity::new();

        assert!(identity.matches(Some(identity.generation), Some(identity.incarnation_id)));
        assert!(!identity.matches(None, Some(identity.incarnation_id)));
        assert!(!identity.matches(Some(identity.generation + 1), Some(identity.incarnation_id)));
        assert!(!identity.matches(Some(identity.generation), Some(uuid::Uuid::new_v4())));
    }
}
