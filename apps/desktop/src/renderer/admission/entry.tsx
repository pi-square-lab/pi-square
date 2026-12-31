import { createRoot } from "react-dom/client";
import type { AdmissionBridge } from "../../shared/admission-dialog";
import "../styles.css";
import { AdmissionApp } from "./AdmissionApp";

const root = document.getElementById("root");
const { admission } = window as Window & { admission?: AdmissionBridge };
if (!root || !admission) throw new Error("Missing admission window root or bridge");

export const admissionRoot = createRoot(root);
admissionRoot.render(<AdmissionApp bridge={admission} />);
