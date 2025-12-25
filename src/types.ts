// TypeScript types for Override Checker plugin

export interface Override {
    instanceId: string;
    instanceName: string;
    nodeId: string;
    nodePath: string;
    property: string;
    originalValue: string;        // Display-friendly string
    originalRaw: any;             // Actual value for reverting
    originalBindingId?: string;   // Variable binding ID if original was a variable
    overriddenValue: string;      // Display-friendly string
    isLibraryComponent: boolean;  // Can't revert library components
}

export interface ScanResult {
    totalInstances: number;
    overrides: Override[];
    errors: string[];
}

export interface PropertyValue {
    displayValue: string;
    rawValue: any;
    variableName?: string;
}

export type ScanMode = 'selection' | 'page';

export interface UIMessage {
    type: 'scan' | 'revert' | 'revert-all' | 'go-to-node' | 'debug';
    mode?: ScanMode;
    override?: Override;
    overrides?: Override[];
    nodeId?: string;
}

export interface PluginMessage {
    type: 'scan-result' | 'revert-result' | 'error' | 'no-selection' | 'debug-result';
    result?: ScanResult;
    success?: boolean;
    message?: string;
    debugData?: DebugData;
}

export interface DebugFieldValue {
    field: string;
    value: string;
}

export interface DebugNodeOverride {
    nodeId: string;
    nodeName: string;
    nodeType: string;
    overriddenFields: DebugFieldValue[];
    // Main component corresponding node
    mainNodeId: string | null;
    mainNodeName: string | null;
    mainNodeFields: DebugFieldValue[];
}

export interface DebugInstanceData {
    instanceId: string;
    instanceName: string;
    mainComponentName: string;
    isLibrary: boolean;
    rawOverrides: DebugNodeOverride[];
}

export interface DebugData {
    instances: DebugInstanceData[];
    totalNodes: number;
    totalFields: number;
}
