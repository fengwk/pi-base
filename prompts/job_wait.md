Yield until any specified background job ends or new input resumes your work.

Make this the only tool call in your response. Supply one or more full job IDs (jb_…) for your own background shell or subagent jobs. Detached processes and session IDs are not waitable.

Other results are recorded without waking you during this wait. Results arrive through normal job receipts, not a second tool reply. If a target has already ended, this call returns its status without pausing.
