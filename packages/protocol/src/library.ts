export interface SkillSummary {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly filePath: string;
  readonly contentDigest: string;
  readonly disableModelInvocation: boolean;
}

export interface SkillDetail extends SkillSummary {
  readonly content: string;
}

export interface ExecutionSummary {
  readonly kind: "codemode" | "workflow";
  readonly executionId: string;
  readonly label: string;
  readonly status: "running" | "paused" | "completed" | "failed" | "cancelled" | "interrupted";
  readonly toolNames: readonly string[];
  readonly callCount: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly program?: {
    readonly mode: "script";
    /** Absent when the Program is in the global library or a folder. */
    readonly projectId?: string;
    /** The skill or Capability folder that holds the Program. */
    readonly folderId?: string;
    readonly name: string;
    readonly revision: number;
    readonly definitionRevisionId: string;
  };
}

export interface ExecutionArtifact {
  readonly artifactId: string;
  readonly path: string;
  readonly mediaType: string;
  readonly preview: string;
  readonly truncated: boolean;
}

export interface ProgramSummary {
  readonly mode: "script" | "workflow";
  readonly scope: "project" | "global";
  /** A project Program with the same name runs instead of this global one. */
  readonly shadowed?: boolean;
  /** The project revision this global Program was promoted from. */
  readonly promotedFrom?: string;
  /** A direct edit to this Program that Noesis could not record. The last revision stays current. */
  readonly editProblem?: string;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly definitionDigest: string;
  readonly workingPath: string;
  readonly sourceDigest?: string;
  readonly sourceWorkingPath?: string;
  readonly requiredTools: readonly string[];
  readonly phaseNames: readonly string[];
}

export interface ProgramDetail extends ProgramSummary {
  readonly inputSchema: string;
  readonly outputSchema: string;
  readonly source?: string;
  readonly phases?: readonly {
    readonly name: string;
    readonly description: string;
    readonly requiredTools: readonly string[];
    readonly source: string;
  }[];
}

export interface ExecutionDetail extends ExecutionSummary {
  readonly parentExecutionId?: string;
  readonly catalogDigest?: string;
  readonly sourceDigest?: string;
  readonly sourceArtifact?: ExecutionArtifact;
  readonly stdoutArtifact?: ExecutionArtifact;
  readonly stderrArtifact?: ExecutionArtifact;
  readonly result?: string;
  readonly error?: string;
  readonly phases?: readonly {
    readonly index: number;
    readonly name: string;
    readonly status: string;
    readonly executionId?: string;
    readonly error?: string;
  }[];
}
