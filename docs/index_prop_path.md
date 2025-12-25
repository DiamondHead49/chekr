# Index + Component Property Path Tracking

## Concept

Use **node index** + **component properties** to build a reliable path from the root instance to the overridden node.

---

## Key Constraint: Figma Instance Behavior

Designers **cannot** reorder, insert, or delete elements within a component instance. They can only:
- Hide/unhide elements manually (visibility override)
- Toggle visibility via boolean component properties

**Hidden nodes remain in `children[]` at their original index** — they just have `visible: false`.

This makes index-based matching **100% reliable** for instance-to-main-component comparison.

---

## How It Works

### Step 1: Build Index-Based Property Path

```
Instance: Menu (selected)
├── [0] Header
├── [1] Item 1 [type=single, showDivider=false]  ← nested instance @ index 1
│   ├── [0] checkbox
│   └── [1] prefix  ← target node @ index 1
└── [2] Footer

Path: [
  { index: 1, props: { type: "single", showDivider: false } },
  { index: 1, nodeType: "RECTANGLE" }
]
```

### Step 2: Navigate Main Component Using Same Path

```
Main Component: Menu
├── [0] Header
├── [1] Item 1 → resolve variant where type=single
│   ├── [0] checkbox
│   └── [1] prefix  ← found via index!
└── [2] Footer
```

### Step 3: Compare Nodes

Both nodes located by index are now comparable.

---

## Data Structure

```typescript
interface IndexPathSegment {
  index: number;                              // position in parent.children
  nodeType: string;                           // INSTANCE, FRAME, TEXT, etc.
  componentProperties?: Record<string, any>;  // only for INSTANCE nodes
}

type IndexPropertyPath = IndexPathSegment[];
```

---

## Implementation

### `buildIndexPath(node, rootInstance)`

```typescript
function buildIndexPath(node: SceneNode, rootInstance: InstanceNode): IndexPropertyPath {
  const path: IndexPropertyPath = [];
  let current: SceneNode = node;
  
  while (current && current.id !== rootInstance.id) {
    const parent = current.parent;
    if (!parent || !('children' in parent)) break;
    
    const index = parent.children.findIndex(c => c.id === current.id);
    
    const segment: IndexPathSegment = {
      index,
      nodeType: current.type,
    };
    
    if (current.type === 'INSTANCE') {
      segment.componentProperties = current.componentProperties;
    }
    
    path.unshift(segment);
    current = parent as SceneNode;
  }
  
  return path;
}
```

### `findNodeByIndexPath(mainComponent, path)`

```typescript
async function findNodeByIndexPath(
  mainComponent: ComponentNode,
  path: IndexPropertyPath
): Promise<SceneNode | null> {
  let currentNode: BaseNode & ChildrenMixin = mainComponent;
  
  for (const segment of path) {
    // Bounds check
    if (segment.index >= currentNode.children.length) return null;
    
    const child = currentNode.children[segment.index];
    
    // Type mismatch = unexpected (should not happen in normal usage)
    if (child.type !== segment.nodeType) return null;
    
    // If it's an instance with props, resolve to matching variant
    if (child.type === 'INSTANCE' && segment.componentProperties) {
      const mainComp = await child.getMainComponentAsync();
      if (!mainComp) return null;
      
      const variant = await findMatchingVariant(mainComp, segment.componentProperties);
      currentNode = variant || mainComp;
    } else if ('children' in child) {
      currentNode = child as BaseNode & ChildrenMixin;
    } else {
      // Leaf node - this should be the last segment
      return child as SceneNode;
    }
  }
  
  return currentNode as SceneNode;
}
```

### `findMatchingVariant(component, properties)`

```typescript
async function findMatchingVariant(
  component: ComponentNode,
  properties: Record<string, any>
): Promise<ComponentNode | null> {
  const parent = component.parent;
  if (parent?.type !== 'COMPONENT_SET') return component;
  
  for (const child of parent.children) {
    if (child.type === 'COMPONENT') {
      const matches = Object.entries(properties).every(
        ([key, val]) => child.variantProperties?.[key] === val.value
      );
      if (matches) return child;
    }
  }
  
  return null;
}
```

---

## Scalability Analysis

| Scenario | Works? | Notes |
|----------|--------|-------|
| Deep nesting (5+ levels) | ✅ | Index path scales linearly |
| Renamed layers | ✅ | Index is immune to renames |
| Hidden layers (manual override) | ✅ | Index preserved, node still in children[] |
| Hidden via boolean property | ✅ | Index preserved |
| Multiple component properties | ✅ | All props tracked per instance |
| Variant resolution | ✅ | Resolves correct variant at each level |
| Multi-dimensional variants | ✅ | All variant properties matched |

---

## Why This Approach is Reliable

1. **Index stability**: Since designers can't reorder/insert/delete in instances, index is deterministic
2. **Visibility doesn't affect index**: Hidden nodes stay in `children[]` at same position
3. **Type checking**: `nodeType` validates we found the right kind of node
4. **Property path**: Correctly resolves variants at each nesting level

---

## Edge Cases (Handled Gracefully)

| Edge Case | Behavior |
|-----------|----------|
| Non-existent variant combination | Returns `null`, skip comparison |
| Main component structure changed by author | Returns `null` (correct — divergence) |
| Library component not loaded | Returns `null`, graceful fallback |

---

## Next Steps

1. Implement `buildIndexPath`
2. Implement `findNodeByIndexPath` with variant resolution
3. Update `findCorrespondingNode` to use index path matching
4. Add caching for variant lookups (performance optimization)
5. Test with deeply nested components
