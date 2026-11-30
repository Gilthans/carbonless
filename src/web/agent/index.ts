/**
 * Puts Ask agent in every selection's bar, after Comment, then Glossary
 * (CAR-335). App imports it once.
 */
import { registerSelectionAction } from "../files/selectionActions";
import { GLOSSARY_ACTION } from "../glossary/glossaryAction";
import { ASK_AGENT_ACTION } from "./askAgentAction";

registerSelectionAction(ASK_AGENT_ACTION);
registerSelectionAction(GLOSSARY_ACTION);
